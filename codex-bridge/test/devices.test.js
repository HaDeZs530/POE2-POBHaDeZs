// Runs the built Worker and its hub in Cloudflare's local runtime. Synthetic values only.
// Set LUAJIT to a LuaJIT with lua-utf8 to use the real PoB engine in the end-to-end test.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { WebSocketServer } from "ws";
import worker from "../src/index.js";

const require = createRequire(import.meta.url);
const { PobReader, TIMES, run } = require("../../tools/pob-companion/companion.js");
const REPO = path.resolve(import.meta.dirname, "..", "..");

const CODEX = "codex.access", HOME = "home.access", SECOND = "second.access";
const base = "https://bridge.example.com";
const nonce = "0123456789abcdef".repeat(3);
const devicesPath = `/v1/devices?nonce=${nonce}`, healthPath = `/v1/health?nonce=${nonce}`;
const phase1 = {
	ALLOWED_HOST: "bridge.example.com", TEAM_DOMAIN: "https://team.cloudflareaccess.com", POLICY_AUD: "aud", SERVICE_TOKEN_CLIENT_ID: CODEX,
};
const bindings = { ...phase1, DEVICE_HOME_CLIENT_ID: HOME, DEVICE_SECOND_CLIENT_ID: SECOND };
const sample = {
	session: "1".repeat(32), buildId: "b".repeat(32), sha: "c".repeat(40), unsaved: false, sequence: 1, revision: 4,
	level: 88, Life: 2571, EnergyShield: 5221, Spirit: 498, SpiritUnreserved: -12.5,
	overrides: [{ id: "Metadata/Monsters/Example", cost: 30, pobCost: 40 }],
};
const storage = mkdtempSync(path.join(tmpdir(), "hub-storage-"));
let mf, key, logs = "";
const open = new Set();

before(async () => {
	key = await generateKeyPair("RS256");
	const jwk = { ...(await exportJWK(key.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
	const script = { modules: true, scriptPath: path.join(import.meta.dirname, "..", "dist", "index.js"), compatibilityDate: "2026-12-01", outboundService: () => Response.json({ keys: [jwk] }) };
	mf = new Miniflare({ ...convertV4MiniflareOptions({
		handleRuntimeStdio(stdout, stderr) {
			for (const stream of [stdout, stderr]) stream.on("data", (data) => (logs += data));
		},
		workers: [
			{ ...script, name: "main", bindings, durableObjects: { DEVICE_HUB: { className: "DeviceHub", useSQLite: true } } },
			// The same hub, seen by a Worker whose home setting has been removed
			{ ...script, name: "home-removed", bindings: { ...bindings, DEVICE_HOME_CLIENT_ID: "" }, durableObjects: { DEVICE_HUB: { className: "DeviceHub", scriptName: "main", useSQLite: true } } },
		],
	}), resourcePersistencePath: storage });
	await mf.ready;
});
afterEach(async () => {
	for (const pc of open) if (pc.socket.readyState === 1) pc.socket.close();
	open.clear();
	await sleep(50);
});
after(async () => {
	await mf.dispose();
	rmSync(storage, { recursive: true, force: true });
});

const sign = (clientId, exp = "24h") => new SignJWT({ type: "app", common_name: clientId, sub: "" })
	.setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(phase1.TEAM_DOMAIN).setAudience(["aud"]).setIssuedAt().setExpirationTime(exp).sign(key.privateKey);

async function call(clientId, target, { method = "GET", via = "main", headers = {}, exp } = {}) {
	const from = await mf.getWorker(via);
	return from.fetch(base + target, { method, headers: { ...headers, "Cf-Access-Jwt-Assertion": await sign(clientId, exp) } });
}
async function devices(via) {
	const response = await call(CODEX, devicesPath, { via });
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("Cache-Control"), "no-store");
	assert.equal(response.headers.get("Content-Type"), "application/json");
	const body = await response.json();
	assert.deepEqual([body.version, body.nonce], [1, nonce]);
	return body.devices;
}

// A PC connection. `answer` gets each question and the connection; by default it sends the sample.
async function connect(clientId, answer = (question, pc) => pc.reply(question.id, sample), exp) {
	const response = await call(clientId, "/v1/connect", { headers: { Upgrade: "websocket" }, exp });
	assert.equal(response.status, 101);
	const socket = response.webSocket;
	const pc = { socket, questions: [], frames: [], reply: (id, observation) => socket.send(JSON.stringify({ id, observation })) };
	pc.closed = new Promise((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
	socket.addEventListener("message", ({ data }) => {
		pc.frames.push(data);
		if (data === "pong") return;
		const question = JSON.parse(data);
		pc.questions.push(question);
		answer(question, pc);
	});
	socket.accept();
	open.add(pc);
	return pc;
}

test("Codex gets exactly the agreed structure, read when it asks", async () => {
	const home = await connect(HOME);
	await connect(SECOND, (q, pc) => pc.reply(q.id, { ...sample, session: "2".repeat(32), overrides: [] }));
	await sleep(100);
	assert.equal(home.frames.length, 0, "nothing passes before Codex asks");
	assert.deepEqual(await devices(), [
		{ device: "home", ageSeconds: 0, ...sample },
		{ device: "second", ageSeconds: 0, ...sample, session: "2".repeat(32), overrides: [] },
	]);
	assert.deepEqual(Object.keys(home.questions[0]), ["type", "id"]);
});

test("no PCs, or no open build, is an empty list", async () => {
	assert.deepEqual(await devices(), []);
	await connect(HOME, (q, pc) => pc.reply(q.id, null));
	assert.deepEqual(await devices(), []);
});

test("each identity can only do its own job", async () => {
	const upgrade = { headers: { Upgrade: "websocket" } };
	assert.equal((await call(CODEX, "/v1/connect", upgrade)).status, 403);
	assert.equal((await call("stranger.access", "/v1/connect", upgrade)).status, 403);
	assert.equal((await call(HOME, devicesPath)).status, 403);
	assert.equal((await call(HOME, "/v1/connect")).status, 426);
	assert.equal((await call(CODEX, "/v1/devices", { method: "POST" })).status, 405);
	assert.equal((await call(CODEX, "/v1/devices?nonce=BAD")).status, 400);
	for (const id of [CODEX, HOME, SECOND]) assert.equal((await call(id, healthPath)).status, 200);
});

test("simultaneous questions share one reading", async () => {
	const home = await connect(HOME, async (q, pc) => {
		await sleep(300);
		pc.reply(q.id, sample);
	});
	const answers = await Promise.all(Array.from({ length: 8 }, () => devices()));
	for (const answer of answers) assert.equal(answer.length, 1);
	assert.equal(home.questions.length, 1);
	await devices();
	assert.equal(home.questions.length, 2);
	assert.notEqual(home.questions[0].id, home.questions[1].id);
});

test("a PC that disconnects mid-question does not hold up the other", async () => {
	await connect(HOME, (q, pc) => pc.socket.close());
	await connect(SECOND);
	const started = Date.now();
	assert.deepEqual((await devices()).map((d) => d.device), ["second"]);
	assert.ok(Date.now() - started < 3000);
});

test("a silent PC is left out within 10 seconds, and its late answer is never used", async () => {
	const home = await connect(HOME, () => {});
	await connect(SECOND);
	const started = Date.now();
	assert.deepEqual((await devices()).map((d) => d.device), ["second"]);
	const took = Date.now() - started;
	assert.ok(took > 8000 && took < 10_000, `took ${took} ms`);
	home.reply(home.questions[0].id, { ...sample, Life: 1 });
	const next = devices();
	while (home.questions.length < 2) await sleep(10);
	home.reply(home.questions[1].id, { ...sample, sequence: 2 });
	assert.deepEqual((await next).map((d) => [d.device, d.sequence, d.Life]), [["home", 2, 2571], ["second", 1, 2571]]);
});

test("replayed, invented and borrowed request IDs are ignored", async () => {
	let used;
	const wrong = { ...sample, Life: 1 };
	const second = await connect(SECOND, () => {});
	const home = await connect(HOME, async (q, pc) => {
		if (used) pc.reply(used, wrong); // the last question's ID again
		pc.reply("f".repeat(32), wrong);
		while (!second.questions.length) await sleep(5);
		second.reply(q.id, wrong); // home's ID on the other PC's connection
		pc.socket.send("not json");
		await sleep(100);
		pc.reply(q.id, sample);
		pc.reply(q.id, wrong); // answered twice
		second.reply(second.questions.at(-1).id, null);
		used = q.id;
	});
	for (let i = 0; i < 2; i++) assert.deepEqual((await devices()).map((d) => [d.device, d.Life]), [["home", 2571]]);
	assert.equal(home.questions.length, 2);
});

const bad = {
	"a claimed device name": { device: "second" }, "a file path": { path: "C:\\Users\\x" }, "a missing field": { Life: undefined },
	"a stat that is text": { Life: "2571" }, "a null stat": { Spirit: null }, "a fractional sequence": { sequence: 1.5 },
	"sequence zero": { sequence: 0 }, "an upper-case session": { session: "A".repeat(32) }, "level 101": { level: 101 },
	"a path as monster id": { overrides: [{ id: "C:/Users/x", cost: 1, pobCost: 1 }] },
	"an extra override field": { overrides: [{ ...sample.overrides[0], name: "x" }] },
	"overrides that are not a list": { overrides: {} },
};
test("an answer that is not exactly the agreed fields is left out", async () => {
	let change;
	await connect(HOME, (q, pc) => pc.reply(q.id, { ...sample, ...change }));
	for (const [name, value] of Object.entries(bad)) {
		change = value;
		assert.deepEqual(await devices(), [], name);
	}
	change = {};
	assert.equal((await devices()).length, 1);
});

test("removing a PC's setting cuts off its open connection", async () => {
	const home = await connect(HOME);
	await connect(SECOND);
	assert.deepEqual((await devices("home-removed")).map((d) => d.device), ["second"]);
	assert.equal(home.questions.length, 0);
	assert.equal(await home.closed, 4003);
	assert.deepEqual((await devices()).map((d) => d.device), ["second"]);
});

test("a connection is closed when its sign-in expires", async () => {
	const home = await connect(HOME, undefined, "2s");
	assert.equal((await devices()).length, 1);
	assert.equal(await Promise.race([home.closed, sleep(6000, "still open")]), 4001);
	assert.deepEqual(await devices(), []);
});

test("a connection never lasts more than an hour", async () => {
	const realFetch = globalThis.fetch;
	const jwk = { ...(await exportJWK(key.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
	globalThis.fetch = async () => Response.json({ keys: [jwk] });
	try {
		let connection;
		const DEVICE_HUB = { idFromName: (name) => name, get: () => ({ fetch: async (url, init) => ((connection = JSON.parse(init.headers["X-Connection"])), new Response()) }) };
		const headers = { Upgrade: "websocket", "Cf-Access-Jwt-Assertion": await sign(HOME, "24h") };
		await worker.fetch(new Request(`${base}/v1/connect`, { headers }), { ...bindings, DEVICE_HUB });
		const minutes = (connection.expires - Date.now()) / 60_000;
		assert.ok(minutes > 59 && minutes <= 60, `${minutes} minutes`);
		// Without the Phase 2 settings, health still works and nobody is a PC
		const ask = async (id, target) => (await worker.fetch(new Request(base + target, { headers: { "Cf-Access-Jwt-Assertion": await sign(id) } }), phase1)).status;
		assert.deepEqual([await ask(CODEX, healthPath), await ask(HOME, healthPath), await ask(CODEX, devicesPath)], [200, 403, 503]);
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("a PC's newest connection replaces its older one", async () => {
	const older = await connect(HOME);
	const newer = await connect(HOME);
	assert.equal(await older.closed, 4000);
	assert.equal((await devices()).length, 1);
	assert.deepEqual([older.questions.length, newer.questions.length], [0, 1]);
});

test("a keepalive gets a bare pong", async () => {
	const home = await connect(HOME);
	home.socket.send("ping");
	while (!home.frames.length) await sleep(10);
	assert.deepEqual(home.frames, ["pong"]);
});

// Stands in for Cloudflare Access: checks the token, signs the caller in, and carries the connection to the Worker.
async function startAccess(port = 0) {
	const access = { revoked: false, sent: [], sockets: new Set() };
	const allowed = (request) => !access.revoked && request.headers["cf-access-client-id"] === HOME && request.headers["cf-access-client-secret"] === "synthetic-secret";
	const wss = new WebSocketServer({ noServer: true });
	const server = http.createServer(async (request, response) => {
		if (!allowed(request)) return response.writeHead(401).end();
		const answer = await call(HOME, request.url);
		response.writeHead(answer.status).end(await answer.text());
	});
	server.on("upgrade", async (request, socket, head) => {
		if (!allowed(request)) return socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
		const upstream = (await call(HOME, request.url, { headers: { Upgrade: "websocket" }, exp: access.exp })).webSocket;
		wss.handleUpgrade(request, socket, head, (client) => {
			access.sockets.add(client);
			upstream.addEventListener("message", ({ data }) => client.send(data));
			upstream.addEventListener("close", ({ code }) => client.close(code));
			client.on("message", (data) => {
				access.sent.push(String(data));
				upstream.send(String(data));
			});
			client.on("close", () => {
				access.sockets.delete(client);
				upstream.close();
			});
			upstream.accept();
		});
	});
	await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
	access.port = server.address().port;
	access.stop = () => {
		for (const client of access.sockets) client.terminate();
		return new Promise((resolve) => server.close(resolve));
	};
	return access;
}

// PoB for the end-to-end test: the real engine when LUAJIT is set, otherwise a small stand-in for its request queue.
async function startPob(dir) {
	if (process.env.LUAJIT) {
		const pob = spawn(process.env.LUAJIT, ["../tools/pob-companion/test/headless_pob.lua", dir], { cwd: path.join(REPO, "src"), stdio: ["ignore", "ignore", "inherit"] });
		while (!existsSync(dir + "ready")) {
			assert.equal(pob.exitCode, null, "PoB engine stopped");
			await sleep(50);
		}
		return () => pob.kill();
	}
	const state = { buildOpen: true, build: "C:/Users/someone/Synthetic Secret Name.xml|Synthetic Secret Name", revision: 1, unsaved: true };
	const stats = { Life: 100, EnergyShield: 0, Spirit: 200, SpiritUnreserved: 200 };
	const results = { status: { spectreCostOverrides: [] }, get_build: { character: { level: 1 }, stats }, get_stats: stats };
	const timer = setInterval(() => {
		let request;
		try {
			request = JSON.parse(readFileSync(dir + "request.json", "utf8"));
		} catch {
			return;
		}
		rmSync(dir + "request.json");
		writeFileSync(`${dir}response-${request.id}.json`, JSON.stringify({ id: request.id, ok: true, result: results[request.command], state }));
	}, 5);
	return () => clearInterval(timer);
}

test("end to end: PoB, companion, sign-in, Worker and Codex, through drops and a revoked token", { timeout: 60_000 }, async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "bridge-pob-")) + "/";
	const stopPob = await startPob(dir);
	let access = await startAccess();
	const { port } = access;
	const said = [];
	let pobOpen = true;
	const credential = { id: HOME, secret: "synthetic-secret", salt: "salt" };
	const headers = { "CF-Access-Client-Id": credential.id, "CF-Access-Client-Secret": credential.secret };
	const companion = run({
		loadCredential: () => credential, sha: "c".repeat(40), log: (message) => said.push(message), pobRunning: async () => pobOpen,
		createReader: () => new PobReader(undefined, { ...process.env, POB_AI_BRIDGE_DIR: dir }),
		open: () => new WebSocket(`ws://127.0.0.1:${port}/v1/connect`, { headers }),
		refused: async () => (await fetch(`http://127.0.0.1:${port}${healthPath}`, { headers })).status === 401,
		times: { ...TIMES, keepalive: 100, firstRetry: 50, longestRetry: 200, pobGrace: 0, pobCheck: 100 },
	});
	const waitFor = async (check, what) => {
		for (let i = 0; !(await check()); i++) {
			assert.ok(i < 100, `waited too long for ${what}; the companion said: ${said.join(" | ")}`);
			await sleep(50);
		}
	};
	const connected = () => waitFor(() => access.sockets.size === 1, "a connection");
	try {
		await connected();
		await sleep(400);
		assert.ok(access.sent.length >= 2);
		assert.deepEqual([...new Set(access.sent)], ["ping"], "only bare keepalives pass while idle");

		const [first] = await devices();
		assert.deepEqual(Object.keys(first).sort(), ["device", "ageSeconds", ...Object.keys(sample)].sort());
		assert.deepEqual([first.device, first.level, first.Spirit, first.sequence], ["home", 1, 200, 1]);
		if (process.env.LUAJIT) {
			writeFileSync(dir + "edit", "");
			await waitFor(() => !existsSync(dir + "edit"), "the edit");
			assert.equal(readFileSync(dir + "read", "utf8"), readFileSync(dir + "ready", "utf8"), "readings do not change the build");
			const [edited] = await devices();
			assert.ok(edited.revision > first.revision && edited.Life > first.Life, "an edit shows in the next answer");
		}

		await access.stop(); // the internet drops
		await sleep(300);
		assert.deepEqual(await devices(), []);
		access = await startAccess(port);
		await connected();
		const [again] = await devices();
		assert.equal(again.session, first.session);
		assert.ok(again.sequence > first.sequence);

		access.exp = "2s"; // the next sign-in is a short one, so its expiry can be watched
		for (const client of access.sockets) client.terminate();
		await waitFor(() => access.sockets.size === 0, "the drop");
		await connected();
		access.exp = undefined;
		const [short] = access.sockets;
		await waitFor(() => access.sockets.size === 1 && !access.sockets.has(short), "a new sign-in after the old one expired");
		assert.equal((await devices()).length, 1);

		access.revoked = true; // the token is deleted; the connection ends and cannot come back
		for (const client of access.sockets) client.terminate();
		await waitFor(() => said.some((message) => message.includes("refused this PC's token")), "the refusal");
		assert.deepEqual(await devices(), []);
		access.revoked = false;
		await connected();
		assert.equal((await devices()).length, 1);

		const observations = access.sent.filter((message) => message !== "ping");
		assert.doesNotMatch(observations.join(), /Synthetic|Users|\.xml|synthetic-secret/);
		assert.doesNotMatch(said.join(), /Synthetic|Users|synthetic-secret|\d{2,}/, "the companion's own window shows no build data");
		pobOpen = false;
		await companion;
		assert.match(said.at(-1), /closed/);
	} finally {
		pobOpen = false;
		await companion;
		stopPob();
		await access.stop();
	}
});

test("no build data was stored or logged by anything above", async () => {
	const files = readdirSync(storage, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
	assert.ok(files.length > 0);
	const stored = files.map((entry) => readFileSync(path.join(entry.parentPath, entry.name), "latin1")).join("\n") + logs;
	for (const text of ["Metadata/Monsters", sample.buildId, sample.sha, sample.session, "EnergyShield", "overrides", "ageSeconds"]) {
		assert.ok(!stored.includes(text), text);
	}
});
