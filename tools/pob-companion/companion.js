#!/usr/bin/env node
// Sends a few read-only numbers from the open Path of Building build to the Codex bridge.
// It only makes outgoing HTTPS requests; nothing can connect to it. It reads the build through the existing
// MCP server (tools/pob-mcp/server.js) and can call only the three read tools listed in READ_TOOLS.
"use strict";

const { spawn, spawnSync, execFile } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");

const REPO = path.resolve(__dirname, "..", "..");
const MCP_SERVER = path.join(REPO, "tools", "pob-mcp", "server.js");
const POB_EXE = "Path{space}of{space}Building-PoE2.exe";
const READ_TOOLS = Object.freeze(["status", "get_build", "get_stats"]);
const STATS = Object.freeze(["Life", "EnergyShield", "Spirit", "SpiritUnreserved"]);
const INTERVAL_MS = 15000;
const START_GRACE_MS = 60000;
const LOCK_STALE_MS = 60000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Talks to the existing MCP server over stdio, one call at a time.
class PobReader {
	constructor(serverPath = MCP_SERVER, env = process.env) {
		this.nextId = 1;
		this.waiting = new Map();
		this.child = spawn(process.execPath, [serverPath], {
			env: { ...env, POB_AI_BRIDGE_TIMEOUT_MS: "8000" },
			stdio: ["pipe", "pipe", "ignore"],
			windowsHide: true,
		});
		this.child.stdin.on("error", () => {}); // reported by the exit handler
		this.child.on("error", () => this.fail());
		this.child.on("exit", () => this.fail());
		readline.createInterface({ input: this.child.stdout }).on("line", (line) => {
			const message = JSON.parse(line);
			const waiter = this.waiting.get(message.id);
			this.waiting.delete(message.id);
			if (waiter) waiter.resolve(message);
		});
	}

	fail() {
		this.closed = true;
		for (const { reject } of this.waiting.values()) reject(new Error("the PoB MCP server stopped"));
		this.waiting.clear();
	}

	// Returns { result, state }; throws when PoB does not answer or refuses.
	async call(tool, args = {}) {
		if (!READ_TOOLS.includes(tool)) throw new Error(`'${tool}' is not a read-only tool`);
		if (this.closed) throw new Error("the PoB MCP server stopped");
		const id = this.nextId++;
		const message = await new Promise((resolve, reject) => {
			this.waiting.set(id, { resolve, reject });
			this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: tool, arguments: args } }) + "\n");
		});
		if (message.error || message.result.isError) throw new Error("Path of Building did not answer");
		return JSON.parse(message.result.content[0].text);
	}

	close() {
		this.child.kill();
	}
}

// dkjson writes an empty Lua table as [], and a table with entries as a list
function readOverrides(status) {
	return Object.values(status.result.spectreCostOverrides || [])
		.filter((entry) => typeof entry.cost === "number" && typeof entry.pobCost === "number")
		.map(({ id, cost, pobCost }) => ({ id, cost, pobCost }))
		.sort((a, b) => (a.id < b.id ? -1 : 1));
}

// Reads one snapshot. Returns null when no build is open. Throws "changing" when the build changed between the
// first and last read, so numbers from two different calculations are never mixed.
async function readSnapshot(reader) {
	const before = await reader.call("status");
	if (!before.state.buildOpen) return null;
	const build = await reader.call("get_build");
	const stats = await reader.call("get_stats", { keys: STATS });
	const after = await reader.call("status");

	const mark = (reply) => JSON.stringify([reply.state.build, reply.state.revision, reply.state.unsaved]);
	const overrides = readOverrides(after);
	const coherent = [build, stats, after].every((reply) => mark(reply) === mark(before))
		&& JSON.stringify(readOverrides(before)) === JSON.stringify(overrides)
		&& STATS.every((name) => build.result.stats[name] === stats.result[name]);
	if (!coherent) throw new Error("changing");

	const snapshot = { build: after.state.build, revision: after.state.revision, unsaved: after.state.unsaved, level: build.result.character.level, overrides };
	for (const name of STATS) {
		if (typeof stats.result[name] !== "number") throw new Error(`Path of Building has no value for ${name}`);
		snapshot[name] = stats.result[name];
	}
	return snapshot;
}

async function readCoherentSnapshot(reader, attempts = 3) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await readSnapshot(reader);
		} catch (err) {
			if (err.message !== "changing" || attempt >= attempts) throw err;
			await sleep(300);
		}
	}
}

// Builds the exact message that is sent. The build's name and path leave the PC only as a keyed hash,
// which cannot be turned back into the name.
function toObservation(snapshot, { session, sequence, sha, salt }) {
	return {
		session,
		buildId: crypto.createHmac("sha256", salt).update(snapshot.build).digest("hex").slice(0, 32),
		sha,
		unsaved: snapshot.unsaved,
		sequence,
		revision: snapshot.revision,
		level: snapshot.level,
		Life: snapshot.Life,
		EnergyShield: snapshot.EnergyShield,
		Spirit: snapshot.Spirit,
		SpiritUnreserved: snapshot.SpiritUnreserved,
		overrides: snapshot.overrides,
	};
}

async function send(credential, observation) {
	const response = await fetch(`https://${credential.host}/v1/observations`, {
		method: "POST",
		redirect: "manual",
		signal: AbortSignal.timeout(10000),
		headers: {
			"Content-Type": "application/json",
			"CF-Access-Client-Id": credential.id,
			"CF-Access-Client-Secret": credential.secret,
		},
		body: JSON.stringify(observation),
	});
	const text = await response.text();
	return { status: response.status, device: response.status === 200 ? JSON.parse(text).device : null };
}

// The commit this copy of PoB is running from, read straight from .git so Git itself need not be installed.
function readCommit(repo = REPO) {
	let gitDir = path.join(repo, ".git");
	if (fs.statSync(gitDir).isFile()) {
		gitDir = path.resolve(repo, fs.readFileSync(gitDir, "utf8").replace(/^gitdir:/, "").trim());
	}
	const isCommit = (text) => /^[0-9a-f]{40}$/.test(text);
	const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
	if (isCommit(head)) return head;
	const ref = head.replace(/^ref:\s*/, "");
	const commonFile = path.join(gitDir, "commondir");
	const common = fs.existsSync(commonFile) ? path.resolve(gitDir, fs.readFileSync(commonFile, "utf8").trim()) : gitDir;
	const loose = path.join(common, ref);
	const commit = fs.existsSync(loose)
		? fs.readFileSync(loose, "utf8").trim()
		: fs.readFileSync(path.join(common, "packed-refs"), "utf8").split(/\r?\n/).find((line) => line.endsWith(" " + ref))?.slice(0, 40);
	if (!commit || !isCommit(commit)) throw new Error("no commit found");
	return commit;
}

// { host, id, secret, salt } from Windows Credential Manager, or null when setup has not been run on this PC.
function readCredential() {
	const script = path.join(__dirname, "credential.ps1");
	const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "read"], { encoding: "utf8", windowsHide: true });
	return result.status === 0 && result.stdout.trim() ? JSON.parse(result.stdout) : null;
}

function isPobRunning() {
	return new Promise((resolve) => {
		execFile("tasklist.exe", ["/FI", `IMAGENAME eq ${POB_EXE}`, "/FO", "CSV", "/NH"], { windowsHide: true }, (err, stdout) => {
			resolve(!!err || stdout.includes(POB_EXE)); // when Windows will not say, assume it is running
		});
	});
}

// One companion per copy of PoB, even if the launcher is double-clicked twice. The file's time is refreshed
// while running, so a lock left by a crash expires by itself.
function takeLock(file = path.join(os.tmpdir(), `pob-codex-link-${crypto.createHash("sha256").update(REPO).digest("hex").slice(0, 16)}.lock`)) {
	try {
		if (Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS) fs.rmSync(file, { force: true });
	} catch (err) {
		// no lock file
	}
	try {
		fs.writeFileSync(file, "", { flag: "wx" });
	} catch (err) {
		return null;
	}
	const timer = setInterval(() => fs.utimes(file, new Date(), new Date(), () => {}), LOCK_STALE_MS / 4);
	return () => {
		clearInterval(timer);
		fs.rmSync(file, { force: true });
	};
}

// Runs until PoB closes.
async function run({ loadCredential, sha, createReader, pobRunning, log, interval = INTERVAL_MS, grace = START_GRACE_MS, post = send }) {
	let credential = loadCredential();
	const started = Date.now();
	const newSession = () => crypto.randomBytes(16).toString("hex");
	let session = newSession();
	let sequence = 0;
	let reader = createReader();
	let lastMessage;
	const say = (message) => {
		if (message !== lastMessage) log(message);
		lastMessage = message;
	};
	try {
		for (;;) {
			const next = Date.now() + interval;
			let snapshot = null;
			try {
				snapshot = await readCoherentSnapshot(reader);
				if (!snapshot) say("Waiting for you to open a build in Path of Building.");
			} catch (err) {
				if (Date.now() - started > grace && !(await pobRunning())) {
					say("Path of Building has closed. Goodbye.");
					return;
				}
				say(err.message === "changing" ? "The build is changing; waiting for it to settle." : `Waiting for Path of Building (${err.message}).`);
				if (reader.closed) reader = createReader();
			}
			if (snapshot) {
				sequence++;
				try {
					const { status, device } = await post(credential, toObservation(snapshot, { session, sequence, sha, salt: credential.salt }));
					if (status === 200) {
						say(`Connected. Sharing read-only numbers with Codex as "${device}".`);
					} else if (status === 409) {
						session = newSession();
						sequence = 0;
						say("Starting a new session.");
					} else if (status === 401 || status === 403) {
						say('The bridge refused this PC\'s token. Run "Set up Codex link.bat" to replace it.');
						credential = loadCredential(); // pick up a replacement without restarting
						if (!credential) {
							say("This PC has been unlinked. Goodbye.");
							return;
						}
					} else {
						say(`The bridge answered with error ${status}; trying again.`);
					}
				} catch (err) {
					say("Cannot reach the bridge; trying again. Path of Building is not affected.");
				}
			}
			await sleep(Math.max(0, next - Date.now()));
		}
	} finally {
		reader.close();
	}
}

async function main() {
	const log = (message) => console.log(`${new Date().toLocaleTimeString()}  ${message}`);
	if (!readCredential()) {
		log('This PC is not linked to Codex. Run "Set up Codex link.bat" to link it.');
		return;
	}
	const release = takeLock();
	if (!release) {
		log("The Codex link is already running.");
		return;
	}
	try {
		log("Codex link started. It can only read; it cannot change or save a build. Closing this window stops sharing.");
		let sha;
		try {
			sha = readCommit();
		} catch (err) {
			log("This folder was not downloaded with GitHub Desktop or Git, so its version is unknown and nothing will be shared.");
			await sleep(30000);
			return;
		}
		await run({ loadCredential: readCredential, sha, createReader: () => new PobReader(), pobRunning: isPobRunning, log });
	} finally {
		release();
	}
}

if (require.main === module) {
	main().then(() => process.exit(0));
}

module.exports = { PobReader, READ_TOOLS, readSnapshot, readCoherentSnapshot, toObservation, readCommit, takeLock, run };
