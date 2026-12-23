#!/usr/bin/env node
// MCP server (stdio) for the Path of Building AI bridge.
// It turns each tool call into a request file that the bridge inside the running PoB window picks up,
// waits for the response file, and returns it. No network, no dependencies beyond Node itself.
//
// The bridge folder is <fork>/src/ai-bridge by default; set POB_AI_BRIDGE_DIR to override.
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const BRIDGE_DIR = process.env.POB_AI_BRIDGE_DIR || path.resolve(__dirname, "..", "..", "src", "ai-bridge");
const REQUEST_PATH = path.join(BRIDGE_DIR, "request.json");
const TIMEOUT_MS = Number(process.env.POB_AI_BRIDGE_TIMEOUT_MS || 20000);

// Last state the bridge reported. Edits are sent with this as their "expect", so if the build was changed by hand
// (or a different build was opened) since the assistant last looked, the bridge refuses the edit as stale.
let lastState = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const str = (description) => ({ type: "string", description });
const num = (description) => ({ type: "number", description });
const bool = (description) => ({ type: "boolean", description });
const groupArg = num("Socket group number, from get_build");
const gemArg = { description: "Gem number within the group, or its exact name", type: ["number", "string"] };
const changesArg = {
	type: "array",
	description: "List of edits, each { command, args }. command is one of the edit tools: set_gem, add_gem, remove_gem, add_group, remove_group, set_group, set_main_skill, add_item, equip_item, unequip, delete_item, set_weapon_set, set_config. args are that tool's arguments.",
	items: { type: "object", properties: { command: { type: "string" }, args: { type: "object" } }, required: ["command"] },
};

const TOOLS = [
	{ name: "status", mutates: false, description: "Check that Path of Building is running with the AI bridge on, and see which build is open, whether it has unsaved changes, and which previews exist.", properties: {} },
	{ name: "get_build", mutates: false, description: "Read the open build: character, socket groups and gems (with counts), equipped items, Configuration values, and PoB's calculated stats. Call this before editing, and again whenever an edit is refused as stale.", properties: { includeItemText: bool("Also return the full text of every item") } },
	{ name: "get_stats", mutates: false, description: "Read numbers PoB calculated for the open build. With no arguments returns the main summary. Stats are for the skill currently selected in the sidebar.", properties: { keys: { type: "array", items: { type: "string" }, description: "Exact stat names" }, match: str("Return every stat whose name contains this text, e.g. 'spirit' or 'reserv'"), minion: bool("Read the selected minion's stats instead of the player's") } },
	{ name: "get_item", mutates: false, description: "Get the full text of one item, by slot name (e.g. 'Amulet') or item id.", properties: { slot: str("Slot name"), id: num("Item id") } },
	{ name: "find_gem", mutates: false, description: "Search the gem names PoB knows. Use the exact name with add_gem.", properties: { match: str("Text the gem name contains") } },
	{ name: "find_minion", mutates: false, description: "Search the monsters that can be a Spectre or Companion. Returns each one's id, name and Spirit cost.", properties: { match: str("Text the monster name contains") } },
	{ name: "set_spectre_cost", mutates: false, description: "Override the Spirit cost PoB uses for one spectre monster with the value seen on the gem in game, when PoB's bundled data is out of date. Omit cost to restore PoB's own value. Overrides are listed by status.", properties: { minion: str("Monster id or name"), cost: num("Base Spirit cost shown in game, before reservation efficiency") }, required: ["minion"] },
	{ name: "list_mods", mutates: false, description: "List the individual modifiers PoB is applying to the selected skill and where each comes from (item, gem, passive, config). Use it to explain a number or find why PoB and the game disagree.", properties: { actor: str("player or minion"), names: { type: "array", items: { type: "string" }, description: "Modifier names, e.g. Damage, PhysicalDamage, Speed, Life" }, type: str("INC, MORE, BASE, FLAG, OVERRIDE; omit for all") }, required: ["names"] },
	{ name: "find_config", mutates: false, description: "Search the Configuration tab's options by label, name or tooltip. Returns each option's variable name, type, choices and current value.", properties: { match: str("Text to search for; empty lists the first options") } },
	{ name: "set_gem", mutates: true, description: "Change one gem: enabled, count (how many of this minion or skill are active, which drives Spirit reservation), level, quality.", properties: { group: groupArg, gem: gemArg, enabled: bool("Gem on or off"), count: num("Count"), level: num("Gem level"), quality: num("Gem quality"), minion: str("For a Spectre or Companion gem: the monster's id or name (see find_minion)"), reservation: num("Spirit cost, to pick between same-named monsters"), enableGlobal1: bool("First global effect on or off"), enableGlobal2: bool("Second global effect on or off") }, required: ["group", "gem"] },
	{ name: "add_gem", mutates: true, description: "Add a gem to a socket group. The name must be one PoB knows (see find_gem). For a spectre or companion use the name Spectre or Companion, then choose the monster with set_gem's minion.", properties: { group: groupArg, name: str("Gem name"), level: num("Gem level; omit for the gem's normal maximum"), quality: num("Gem quality"), count: num("Count") }, required: ["group", "name"] },
	{ name: "remove_gem", mutates: true, description: "Remove a gem from a socket group.", properties: { group: groupArg, gem: gemArg }, required: ["group", "gem"] },
	{ name: "add_group", mutates: true, description: "Add an empty socket group.", properties: { label: str("Label"), slot: str("Item slot the group is socketed in, if any") } },
	{ name: "remove_group", mutates: true, description: "Delete a socket group. Groups granted by an item or passive cannot be deleted; disable them with set_group.", properties: { group: groupArg }, required: ["group"] },
	{ name: "set_group", mutates: true, description: "Change a socket group: enabled, includeInFullDPS, label, groupCount.", properties: { group: groupArg, enabled: bool("Group on or off"), includeInFullDPS: bool("Count this group in Full DPS"), label: str("Label"), groupCount: num("Count for item-granted groups") }, required: ["group"] },
	{ name: "set_main_skill", mutates: true, description: "Choose what the sidebar and stats show: the socket group, which active skill in it, and for minion skills which minion and which of its attacks.", properties: { group: groupArg, skill: num("Active skill number within the group"), minion: str("Minion id"), minionSkill: num("Which of the minion's skills") } },
	{ name: "add_item", mutates: true, description: "Create an item from item text (the format PoB accepts when you paste an item) and equip it. The replaced item stays in the build's item list.", properties: { text: str("Item text"), slot: str("Slot name; omit for the item's normal slot"), equip: bool("Set false to add it to the list without equipping") }, required: ["text"] },
	{ name: "equip_item", mutates: true, description: "Equip an item already in the build's item list.", properties: { id: num("Item id"), slot: str("Slot name; omit for the item's normal slot") }, required: ["id"] },
	{ name: "unequip", mutates: true, description: "Empty an item slot.", properties: { slot: str("Slot name") }, required: ["slot"] },
	{ name: "delete_item", mutates: true, description: "Delete an item from the build's item list.", properties: { id: num("Item id") }, required: ["id"] },
	{ name: "set_weapon_set", mutates: true, description: "Switch the active weapon set.", properties: { set: num("1 or 2") }, required: ["set"] },
	{ name: "set_config", mutates: true, description: "Set or clear Configuration tab options. Look option names up with find_config first.", properties: { values: { type: "object", description: "Option variable name -> value (true/false, number, or one of the option's choices)" }, clear: { type: "array", items: { type: "string" }, description: "Option variable names to reset" } } },
	{ name: "edit", mutates: true, description: "Apply several edits to the open build in one step.", properties: { changes: changesArg }, required: ["changes"] },
	{ name: "undo", mutates: true, description: "Undo the last change on one tab of the open build (same as Ctrl+Z there).", properties: { tab: str("skills, items, config or tree") }, required: ["tab"] },
	{ name: "redo", mutates: true, description: "Redo on one tab of the open build.", properties: { tab: str("skills, items, config or tree") }, required: ["tab"] },
	{ name: "show_tab", mutates: false, description: "Switch the PoB window to a tab so the user is looking at the right thing.", properties: { tab: str("import, notes, config, tree, skills, items, calcs, party or compare") }, required: ["tab"] },
	{ name: "preview", mutates: false, description: "What-if: apply edits to a copy of the open build and load the copy into PoB's Compare tab. The open build is not changed. Returns current stats, preview stats and the difference. Use a different label for each candidate to keep several side by side.", properties: { label: str("Name for this preview"), changes: changesArg, show: bool("Set false to leave the window on its current tab") }, required: ["changes"] },
	{ name: "clear_preview", mutates: false, description: "Remove one preview by label, or all previews.", properties: { label: str("Preview name; omit to remove all") } },
	{ name: "apply_preview", mutates: true, description: "Apply a preview's edits to the open build, then remove the preview.", properties: { label: str("Preview name") } },
	{ name: "save", mutates: true, description: "Save the open build to its file. Only call this when the user has asked for the build to be saved.", properties: {} },
];
const TOOL_BY_NAME = Object.fromEntries(TOOLS.map((tool) => [tool.name, tool]));

// Puts the request in the queue, or returns false when another request is waiting there. A hard link fails if the
// file exists, so two MCP servers (an AI app and the Codex link) can never overwrite each other's request.
function claimQueue(tmpPath) {
	try {
		fs.linkSync(tmpPath, REQUEST_PATH);
		return true;
	} catch (err) {
		if (fs.existsSync(REQUEST_PATH)) {
			return false;
		}
		if (err.code === "EEXIST") {
			return false; // picked up between the two checks; try again
		}
	}
	// Drives without hard links: check, then rename
	fs.renameSync(tmpPath, REQUEST_PATH);
	return true;
}

async function callBridge(command, args) {
	const tool = TOOL_BY_NAME[command];
	if (!fs.existsSync(BRIDGE_DIR)) {
		throw new Error(`The bridge folder does not exist: ${BRIDGE_DIR}. Start Path of Building with "Run AI PoB.bat" first.`);
	}
	if (tool.mutates && !lastState) {
		// First edit of the session: learn the current state so the edit can be checked against it
		await callBridge("status", {});
	}
	const id = crypto.randomUUID();
	const request = { id, command, args: args || {} };
	if (tool.mutates && lastState && lastState.buildOpen) {
		request.expect = { build: lastState.build, revision: lastState.revision };
	}
	const deadline = Date.now() + TIMEOUT_MS;
	const responsePath = path.join(BRIDGE_DIR, `response-${id}.json`);
	const tmpPath = REQUEST_PATH + "." + id + ".tmp";
	fs.writeFileSync(tmpPath, JSON.stringify(request));
	try {
		// One request at a time: wait for PoB to pick up any request that is still in flight
		while (!claimQueue(tmpPath)) {
			if (Date.now() >= deadline) {
				throw new Error("Path of Building has not picked up the previous request; is it still running with the AI bridge on?");
			}
			await sleep(25);
		}
	} finally {
		fs.rmSync(tmpPath, { force: true });
	}
	while (Date.now() < deadline) {
		if (fs.existsSync(responsePath)) {
			let response;
			try {
				response = JSON.parse(fs.readFileSync(responsePath, "utf8"));
			} catch (err) {
				await sleep(15); // still being written
				continue;
			}
			fs.rmSync(responsePath, { force: true });
			if (response.state) {
				lastState = response.state;
			}
			return response;
		}
		await sleep(25);
	}
	// Never leave an unanswered request behind: it must not run later against a build the user has since changed
	let withdrawn = false;
	try {
		const pending = JSON.parse(fs.readFileSync(REQUEST_PATH, "utf8"));
		if (pending.id === id) {
			fs.rmSync(REQUEST_PATH, { force: true });
			withdrawn = true;
		}
	} catch (err) {
		// already picked up or gone
	}
	throw new Error(withdrawn
		? 'Path of Building did not respond, so the request was withdrawn and nothing was changed. Start it with "Run AI PoB.bat" and make sure the window is not minimised.'
		: "Path of Building picked up the request but did not answer in time. Call status or get_build to see the current state before doing anything else.");
}

function toolList() {
	return TOOLS.map((tool) => ({
		name: tool.name,
		description: tool.description,
		inputSchema: { type: "object", properties: tool.properties, required: tool.required || [] },
	}));
}

async function handle(message) {
	const { id, method, params } = message;
	if (method === "initialize") {
		return { jsonrpc: "2.0", id, result: { protocolVersion: (params && params.protocolVersion) || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "pob-ai-bridge", version: "0.1.0" } } };
	}
	if (method === "ping") {
		return { jsonrpc: "2.0", id, result: {} };
	}
	if (method === "tools/list") {
		return { jsonrpc: "2.0", id, result: { tools: toolList() } };
	}
	if (method === "tools/call") {
		const name = params && params.name;
		if (!TOOL_BY_NAME[name]) {
			return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${name}` } };
		}
		try {
			const response = await callBridge(name, params.arguments || {});
			const payload = response.ok
				? { result: response.result, state: response.state, duplicate: response.duplicate }
				: { error: response.error, state: response.state };
			return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload) }], isError: !response.ok } };
		} catch (err) {
			return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: String(err.message || err) }], isError: true } };
		}
	}
	if (id === undefined) {
		return null; // notification
	}
	return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
}

let buffer = "";
let queue = Promise.resolve();
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let newline;
	while ((newline = buffer.indexOf("\n")) >= 0) {
		const line = buffer.slice(0, newline).trim();
		buffer = buffer.slice(newline + 1);
		if (!line) continue;
		let message;
		try {
			message = JSON.parse(line);
		} catch (err) {
			continue;
		}
		// Requests are handled strictly one after another so edits reach PoB in the order they were made
		queue = queue.then(async () => {
			const reply = await handle(message);
			if (reply) {
				process.stdout.write(JSON.stringify(reply) + "\n");
			}
		});
	}
});
