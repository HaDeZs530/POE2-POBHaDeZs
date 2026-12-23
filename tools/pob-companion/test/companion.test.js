// node --test tools/pob-companion/test/
// The end-to-end test needs LuaJIT with lua-utf8; name the program in LUAJIT to run it.
"use strict";

const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { PobReader, READ_TOOLS, readSnapshot, readCoherentSnapshot, toObservation, readCommit, takeLock, run } = require("../companion.js");

const REPO = path.resolve(__dirname, "..", "..", "..");
const scratchDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "pob-companion-"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const credential = { host: "bridge.example.com", id: "synthetic.access", secret: "synthetic", salt: "salt" };

// A reader whose build can change between calls
function fakeReader(revisions, { level = 88, buildOpen = true, statOffset = 0 } = {}) {
	let index = 0;
	const calls = [];
	return {
		calls,
		close() {},
		async call(tool) {
			calls.push(tool);
			const revision = revisions[Math.min(index++, revisions.length - 1)];
			const stats = { Life: 2571, EnergyShield: 5221, Spirit: 498, SpiritUnreserved: 12 };
			const state = { buildOpen, build: "C:/Users/someone/Secret.xml|Secret", buildName: "Secret", revision, unsaved: false };
			if (tool === "status") return { state, result: { spectreCostOverrides: [{ id: "Metadata/Monsters/Example", name: "Example", cost: 30, pobCost: 40 }] } };
			if (tool === "get_build") return { state, result: { character: { level }, stats, items: { items: [{ name: "Private" }] } } };
			return { state, result: { ...stats, Life: stats.Life + statOffset } };
		},
	};
}

test("only the three read tools can be called", async () => {
	assert.deepEqual([...READ_TOOLS], ["status", "get_build", "get_stats"]);
	const reader = new PobReader(undefined, { ...process.env, POB_AI_BRIDGE_DIR: scratchDir() });
	const names = [...fs.readFileSync(path.join(REPO, "tools", "pob-mcp", "server.js"), "utf8").matchAll(/^\t\{ name: "(\w+)"/gm)].map((m) => m[1]);
	assert.ok(names.length > 20);
	for (const name of names.filter((n) => !READ_TOOLS.includes(n))) {
		await assert.rejects(reader.call(name), /not a read-only tool/);
	}
	reader.close();
});

test("a message holds only the agreed fields, and no name or path", async () => {
	const snapshot = await readSnapshot(fakeReader([3]));
	const message = toObservation(snapshot, { session: "1".repeat(32), sequence: 2, sha: "c".repeat(40), salt: "salt" });
	assert.deepEqual(message, {
		session: "1".repeat(32), buildId: message.buildId, sha: "c".repeat(40), unsaved: false, sequence: 2, revision: 3, level: 88,
		Life: 2571, EnergyShield: 5221, Spirit: 498, SpiritUnreserved: 12, overrides: [{ id: "Metadata/Monsters/Example", cost: 30, pobCost: 40 }],
	});
	assert.match(message.buildId, /^[0-9a-f]{32}$/);
	assert.doesNotMatch(JSON.stringify(message), /Secret|Users|Private/);
});

test("a build that changes between reads is read again, never mixed", async () => {
	await assert.rejects(readSnapshot(fakeReader([3, 3, 4, 4])), /changing/);
	await assert.rejects(readSnapshot(fakeReader([3], { statOffset: 1 })), /changing/);
	assert.equal((await readCoherentSnapshot(fakeReader([3, 3, 4]))).revision, 4);
});

test("no open build sends nothing", async () => assert.equal(await readSnapshot(fakeReader([1], { buildOpen: false })), null));

test("the run loop numbers messages, restarts a refused session and stops with PoB", async () => {
	const sent = [], logs = [];
	const statuses = [200, 409, 200, 401, 200];
	const reader = fakeReader([1]);
	const original = reader.call;
	reader.call = (tool) => (sent.length >= statuses.length ? Promise.reject(new Error("gone")) : original(tool));
	let loads = 0;
	await run({
		loadCredential: () => (loads++, credential), sha: "c".repeat(40), createReader: () => reader, pobRunning: async () => false,
		log: (m) => logs.push(m), interval: 5, grace: 0,
		post: async (_, message) => (sent.push(message), { status: statuses[sent.length - 1], device: "home" }),
	});
	assert.deepEqual(sent.map((m) => m.sequence), [1, 2, 1, 2, 3]);
	assert.equal(new Set(sent.map((m) => m.session)).size, 2);
	assert.equal(loads, 2);
	assert.match(logs.at(-1), /closed/);
	assert.doesNotMatch(logs.join("\n"), /Secret|Users|synthetic/);
});

test("a lost connection does not stop the companion", async () => {
	let attempts = 0;
	const reader = fakeReader([1]);
	const original = reader.call;
	reader.call = (tool) => (attempts >= 3 ? Promise.reject(new Error("gone")) : original(tool));
	await run({ loadCredential: () => credential, sha: "c".repeat(40), createReader: () => reader, pobRunning: async () => false, log() {}, interval: 1, grace: 0, post: async () => { attempts++; throw new Error("offline"); } });
	assert.equal(attempts, 3);
});

test("the commit is read without Git, loose or packed", () => {
	assert.equal(readCommit(REPO), execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).trim());
	const repo = scratchDir();
	fs.mkdirSync(path.join(repo, ".git"));
	fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/ai-bridge\n");
	fs.writeFileSync(path.join(repo, ".git", "packed-refs"), `# pack-refs\n${"a".repeat(40)} refs/heads/other-ai-bridge\n${"d".repeat(40)} refs/heads/ai-bridge\n`);
	assert.equal(readCommit(repo), "d".repeat(40));
	assert.throws(() => readCommit(scratchDir()));
});

test("only one companion runs, and a crashed one does not block the next", () => {
	const file = path.join(scratchDir(), "lock");
	const release = takeLock(file);
	assert.equal(takeLock(file), null);
	release();
	fs.writeFileSync(file, "");
	fs.utimesSync(file, new Date(Date.now() - 120000), new Date(Date.now() - 120000));
	const again = takeLock(file);
	assert.ok(again);
	again();
});

test("two MCP servers never lose each other's requests", async () => {
	const dir = scratchDir();
	const env = { ...process.env, POB_AI_BRIDGE_DIR: dir };
	const readers = [1, 2, 3].map(() => new PobReader(undefined, env));
	let answered = 0;
	const timer = setInterval(() => { // plays PoB: takes the request file and answers it
		try {
			const request = JSON.parse(fs.readFileSync(path.join(dir, "request.json"), "utf8"));
			fs.rmSync(path.join(dir, "request.json"));
			fs.writeFileSync(path.join(dir, `response-${request.id}.json`), JSON.stringify({ id: request.id, ok: true, result: {}, state: {} }));
			answered++;
		} catch (err) { /* nothing waiting */ }
	}, 1);
	await Promise.all(readers.map(async (reader) => { for (let i = 0; i < 40; i++) await reader.call("status"); }));
	clearInterval(timer);
	readers.forEach((reader) => reader.close());
	assert.equal(answered, 120);
	assert.deepEqual(fs.readdirSync(dir), []);
});

test("end to end with the real PoB engine", { skip: !process.env.LUAJIT, timeout: 60000 }, async () => {
	const dir = scratchDir() + "/";
	const pob = spawn(process.env.LUAJIT, ["../tools/pob-companion/test/headless_pob.lua", dir], { cwd: path.join(REPO, "src"), stdio: ["ignore", "ignore", "inherit"] });
	const exited = new Promise((resolve) => pob.on("exit", resolve));
	try {
		while (!fs.existsSync(dir + "ready")) {
			assert.equal(pob.exitCode, null, "PoB engine stopped");
			await sleep(100);
		}
		const sent = [];
		await run({
			loadCredential: () => credential, sha: readCommit(), log() {}, interval: 200, grace: 0, pobRunning: async () => false,
			createReader: () => new PobReader(undefined, { ...process.env, POB_AI_BRIDGE_DIR: dir }),
			post: async (_, message) => {
				sent.push(message);
				if (sent.length === 3) fs.writeFileSync(dir + "edit", "");
				if (sent.length === 8) {
					fs.writeFileSync(dir + "stop", "");
					await exited;
				}
				return { status: 200, device: "home" };
			},
		});
		const first = sent[0], last = sent.at(-1);
		assert.equal(first.Spirit, 200);
		assert.ok(first.Life > 100 && Number.isFinite(first.EnergyShield) && Number.isFinite(first.SpiritUnreserved));
		assert.equal(first.overrides.length, 1);
		assert.equal(first.overrides[0].cost, 10);
		assert.ok(last.revision > first.revision, "an edit in PoB raises the revision");
		assert.ok(last.Life > first.Life, "and the new number goes with it");
		assert.equal(last.buildId, first.buildId);
		assert.doesNotMatch(JSON.stringify(sent), /Synthetic|Users|Builds/);
		if (process.env.SHOW) console.log(JSON.stringify(last, null, 1));
	} finally {
		pob.kill();
	}
});
