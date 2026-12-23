// node --test tools/pob-companion/test/companion.test.js
// The end-to-end test through the bridge is in codex-bridge/test/devices.test.js.
"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { PobReader, READ_TOOLS, readSnapshot, readCoherentSnapshot, toObservation, readCommit, takeLock, TIMES, run } = require("../companion.js");

const REPO = path.resolve(__dirname, "..", "..", "..");
const scratchDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "pob-companion-"));
const credential = { host: "bridge.invalid", id: "synthetic.access", secret: "synthetic", salt: "salt" };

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

// A connection to a bridge that the test plays itself
class FakeSocket extends EventTarget {
	readyState = 0;
	sent = [];
	accept() {
		this.readyState = 1;
		this.dispatchEvent(new Event("open"));
	}
	send(data) {
		this.sent.push(data);
		if (data === "ping" && !this.dead) this.receive("pong");
	}
	receive(data) {
		this.dispatchEvent(Object.assign(new Event("message"), { data }));
	}
	ask(digit) {
		this.receive(JSON.stringify({ type: "read", id: digit.repeat(32) }));
	}
	close(code = 1000) {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.dispatchEvent(Object.assign(new Event("close"), { code }));
	}
	fail() {
		this.readyState = 3;
		this.dispatchEvent(new Event("error"));
	}
	get answers() {
		return this.sent.filter((data) => data !== "ping").map((data) => JSON.parse(data));
	}
}

function start(options = {}) {
	const link = { sockets: [], logs: [], linked: true, pobOpen: true };
	link.done = run({
		loadCredential: () => (link.linked ? credential : null), sha: "c".repeat(40), createReader: () => options.reader ?? fakeReader([1]),
		pobRunning: async () => link.pobOpen, log: (message) => link.logs.push(message), refused: async () => !!options.refused,
		open: () => (link.sockets.push(new FakeSocket()), link.sockets.at(-1)),
		times: { ...TIMES, keepalive: 40, firstRetry: 10, longestRetry: 40, replacedWait: 200, pobGrace: 0, pobCheck: 10, ...options.times },
	});
	link.until = async (check) => {
		for (let i = 0; !check(link); i++) {
			assert.ok(i < 400, `waited too long: ${check}`);
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	};
	link.stop = () => ((link.pobOpen = false), link.done);
	return link;
}

test("nothing about the build is sent until Codex asks, and each question gets one numbered answer", async () => {
	const link = start();
	const [socket] = link.sockets;
	socket.accept();
	await link.until(() => socket.sent.length >= 2);
	assert.deepEqual([...new Set(socket.sent)], ["ping"]);
	socket.ask("a");
	socket.ask("b");
	await link.until(() => socket.answers.length === 2);
	assert.deepEqual(socket.answers.map((a) => [a.id[0], a.observation.sequence, a.observation.Life]), [["a", 1, 2571], ["b", 2, 2571]]);
	assert.equal(socket.answers[0].observation.session, socket.answers[1].observation.session);
	await link.stop();
	assert.match(link.logs.at(-1), /closed/);
	assert.doesNotMatch(link.logs.join("\n"), /Secret|Users|synthetic|2571/);
});

test("anything other than a well-formed question is ignored", async () => {
	const link = start();
	const [socket] = link.sockets;
	socket.accept();
	for (const message of [{ type: "set_level", id: "a".repeat(32) }, { type: "read", id: "short" }, { type: "read" }]) socket.receive(JSON.stringify(message));
	socket.ask("c");
	await link.until(() => socket.answers.length === 1);
	assert.equal(socket.answers[0].id, "c".repeat(32));
	await link.stop();
});

test("no open build, or a build that keeps changing, is answered with nothing", async () => {
	for (const reader of [fakeReader([1], { buildOpen: false }), fakeReader([1], { statOffset: 1 })]) {
		const link = start({ reader });
		link.sockets[0].accept();
		link.sockets[0].ask("a");
		await link.until(() => link.sockets[0].answers.length === 1);
		assert.equal(link.sockets[0].answers[0].observation, null);
		await link.stop();
	}
});

test("a line that goes dead without closing is noticed and replaced", async () => {
	const link = start();
	link.sockets[0].dead = true;
	link.sockets[0].accept();
	await link.until(() => link.sockets.length === 2);
	assert.equal(link.sockets[0].readyState, 3);
	await link.stop();
});

test("failed connections are retried with growing gaps", async () => {
	const link = start({ times: { firstRetry: 20, longestRetry: 1000, keepalive: 1000 } });
	const at = [];
	while (at.length < 5) {
		await link.until(() => link.sockets.length > at.length);
		at.push(Date.now());
		link.sockets.at(-1).fail();
	}
	assert.ok(at[4] - at[3] >= 80 && at[4] - at[3] > at[1] - at[0], at.join());
	assert.match(link.logs.at(-1), /trying again/);
	await link.stop();
});

test("the hourly sign-in reconnects at once; a refused or removed token is explained", async () => {
	const link = start({ refused: true, times: { firstRetry: 100, longestRetry: 100 } });
	link.sockets[0].accept();
	const closedAt = Date.now();
	link.sockets[0].close(4001);
	await link.until(() => link.sockets.length === 2);
	assert.ok(Date.now() - closedAt < 50);
	link.sockets[1].fail();
	await link.until(() => /refused this PC's token/.test(link.logs.at(-1)));
	link.linked = false;
	await link.done;
	assert.match(link.logs.at(-1), /unlinked/);
});

test("a second PC on the same token does not start a tug of war", async () => {
	const link = start();
	link.sockets[0].accept();
	link.sockets[0].close(4000);
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(link.sockets.length, 1);
	await link.until(() => link.sockets.length === 2);
	await link.stop();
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
