#!/usr/bin/env node
// Answers Codex's questions about the open Path of Building build with a few read-only numbers.
// It opens one outgoing connection to the bridge and waits; nothing can connect to it, and nothing about the
// build is sent until Codex asks. It reads the build through the existing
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
const LOCK_STALE_MS = 60000;
// Close codes from codex-bridge/src/hub.js
const CLOSE_REPLACED = 4000;
const CLOSE_EXPIRED = 4001;
// How long Codex's question stays open at the bridge (READ_DEADLINE_MS in codex-bridge/src/hub.js)
const QUESTION_MS = 9000;
const TIMES = Object.freeze({
	keepalive: 30000,
	firstRetry: 1000,
	longestRetry: 60000,
	steady: 30000, // a connection that lasted this long was a good one, so the next retry is quick again
	replacedWait: 5 * 60000,
	pobCheck: 15000,
	pobGrace: 60000,
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Talks to the existing MCP server over stdio, one call at a time.
class PobReader {
	constructor(serverPath = MCP_SERVER, env = process.env) {
		this.nextId = 1;
		this.waiting = new Map();
		this.child = spawn(process.execPath, [serverPath], {
			env: { ...env, POB_AI_BRIDGE_TIMEOUT_MS: "5000" },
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

const accessHeaders = (credential) => ({ "CF-Access-Client-Id": credential.id, "CF-Access-Client-Secret": credential.secret });

const openSocket = (credential) => new WebSocket(`wss://${credential.host}/v1/connect`, { headers: accessHeaders(credential) });

// A failed WebSocket does not say why, so ask the health check whether this PC's token still works.
async function isRefused(credential) {
	const nonce = crypto.randomBytes(24).toString("hex");
	const response = await fetch(`https://${credential.host}/v1/health?nonce=${nonce}`, {
		redirect: "manual",
		signal: AbortSignal.timeout(10000),
		headers: accessHeaders(credential),
	});
	return response.status === 401 || response.status === 403;
}

// Holds one connection until it ends. Resolves to { opened, code }; code is null when the line went dead.
function holdConnection(socket, { keepalive, onOpen, onQuestion, signal }) {
	return new Promise((resolve) => {
		let opened = false, answered = true, timer;
		const finish = (code) => {
			clearInterval(timer);
			signal.removeEventListener("abort", stop);
			resolve({ opened, code });
			if (socket.readyState <= 1) socket.close();
		};
		const stop = () => finish(null);
		signal.addEventListener("abort", stop);
		// Until it opens, the same timer gives up on a connection attempt that hangs
		timer = setInterval(() => {
			if (!opened || !answered) return finish(null);
			answered = false;
			socket.send("ping");
		}, keepalive);
		socket.addEventListener("open", () => {
			opened = true;
			onOpen();
		});
		socket.addEventListener("error", () => finish(null));
		socket.addEventListener("close", (event) => finish(event.code));
		socket.addEventListener("message", ({ data }) => {
			if (data === "pong") {
				answered = true;
				return;
			}
			const question = JSON.parse(data);
			if (question.type === "read" && /^[0-9a-f]{32}$/.test(question.id)) {
				onQuestion(question.id, (observation) => {
					if (socket.readyState === 1) socket.send(JSON.stringify({ id: question.id, observation }));
				});
			}
		});
	});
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

// Runs until PoB closes or this PC is unlinked.
async function run({ loadCredential, sha, createReader, pobRunning, log, open = openSocket, refused = isRefused, times = TIMES }) {
	const session = crypto.randomBytes(16).toString("hex");
	const ended = new AbortController();
	let sequence = 0;
	let reader = createReader();
	let lastMessage;
	const say = (message) => {
		if (message !== lastMessage) log(message);
		lastMessage = message;
	};
	const pause = (ms) => new Promise((resolve) => {
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			ended.signal.removeEventListener("abort", done);
			resolve();
		}
		ended.signal.addEventListener("abort", done);
	});

	async function answer(salt, askedAt, reply) {
		if (Date.now() - askedAt > QUESTION_MS) return; // the bridge has stopped waiting
		let snapshot = null;
		try {
			if (reader.closed) reader = createReader();
			snapshot = await readCoherentSnapshot(reader);
			log(snapshot ? "Codex asked. Sent the current numbers." : "Codex asked, but no build is open. Sent nothing.");
		} catch (err) {
			log(`Codex asked, but ${err.message === "changing" ? "the build was changing" : "Path of Building did not answer"}. Sent nothing.`);
		}
		reply(snapshot && toObservation(snapshot, { session, sequence: ++sequence, sha, salt }));
	}

	async function watchPob() {
		await pause(times.pobGrace);
		let missing = 0;
		while (!ended.signal.aborted && missing < 2) {
			missing = (await pobRunning()) ? 0 : missing + 1;
			await pause(times.pobCheck);
		}
		if (!ended.signal.aborted) {
			say("Path of Building has closed. Goodbye.");
			ended.abort();
		}
	}

	async function stayConnected() {
		let retry = times.firstRetry;
		let answers = Promise.resolve(); // one reading at a time
		while (!ended.signal.aborted) {
			const credential = loadCredential(); // each time, so a replaced token is picked up without restarting
			if (!credential) {
				say("This PC has been unlinked. Goodbye.");
				ended.abort();
				return;
			}
			const startedAt = Date.now();
			const { opened, code } = await holdConnection(open(credential), {
				keepalive: times.keepalive,
				signal: ended.signal,
				onOpen: () => say("Connected. Codex can now ask for the open build's numbers. Nothing is sent until it does."),
				onQuestion(id, reply) {
					const askedAt = Date.now();
					answers = answers.then(() => answer(credential.salt, askedAt, reply));
				},
			});
			if (ended.signal.aborted) return;
			if (Date.now() - startedAt >= times.steady) retry = times.firstRetry;
			if (code === CLOSE_REPLACED) {
				say("Another PC or window is using this PC's token, so this one is standing by.");
				await pause(times.replacedWait);
				continue;
			}
			if (opened && code === CLOSE_EXPIRED) continue; // the hourly sign-in
			let isTokenRefused = false;
			if (!opened) isTokenRefused = await refused(credential).catch(() => false);
			say(isTokenRefused
				? 'The bridge refused this PC\'s token. Run "Set up Codex link.bat" to replace it.'
				: "Not connected to the bridge; trying again. Path of Building is not affected.");
			await pause(retry * (0.5 + Math.random() / 2)); // spread out, so both PCs do not retry together
			retry = Math.min(retry * 2, times.longestRetry);
		}
	}

	try {
		await Promise.all([watchPob(), stayConnected()]);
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

module.exports = { PobReader, READ_TOOLS, TIMES, readSnapshot, readCoherentSnapshot, toObservation, readCommit, takeLock, run };
