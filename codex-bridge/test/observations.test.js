import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, mock, test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { getPlatformProxy } from "wrangler";
import worker from "../src/index.js";

// Synthetic values only.
const CODEX = "codex.access", HOME = "home.access", SECOND = "second.access";
const nonce = "0123456789abcdef".repeat(3);
const base = "https://bridge.example.com";
const session = (digit) => String(digit).repeat(32);
const sample = {
	session: session(1), buildId: "b".repeat(32), sha: "c".repeat(40), unsaved: false, sequence: 1, revision: 4,
	level: 88, Life: 2571, EnergyShield: 5221, Spirit: 498, SpiritUnreserved: -12.5,
	overrides: [{ id: "Metadata/Monsters/Example", cost: 30, pobCost: 40 }],
};
let proxy, env, key;

before(async () => {
	key = await generateKeyPair("RS256");
	const jwk = { ...(await exportJWK(key.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
	proxy = await getPlatformProxy({ persist: false });
	globalThis.fetch = async () => Response.json({ keys: [jwk] });
	env = {
		ALLOWED_HOST: "bridge.example.com", TEAM_DOMAIN: "https://obs.cloudflareaccess.com", POLICY_AUD: "aud",
		SERVICE_TOKEN_CLIENT_ID: CODEX, DEVICE_HOME_CLIENT_ID: HOME, DEVICE_SECOND_CLIENT_ID: SECOND, DB: proxy.env.DB,
	};
	const sql = readFileSync(new URL("../migrations/0001_observations.sql", import.meta.url), "utf8").replace(/^--.*$/gm, "");
	const split = sql.indexOf("CREATE TRIGGER");
	await env.DB.prepare(sql.slice(0, split)).run();
	await env.DB.prepare(sql.slice(split)).run();
});
beforeEach(() => env.DB.prepare("DELETE FROM observations").run());
after(() => proxy.dispose());

async function call(clientId, method, path, body, settings = env) {
	const claims = { type: "app", sub: "" };
	if (clientId) claims.common_name = clientId;
	const token = await new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" })
		.setIssuer(env.TEAM_DOMAIN).setAudience(["aud"]).setIssuedAt().setExpirationTime("1h").sign(key.privateKey);
	const headers = { "Cf-Access-Jwt-Assertion": token };
	if (body !== undefined) headers["Content-Type"] = "application/json";
	const res = await worker.fetch(new Request(base + path, { method, headers, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }), settings);
	assert.equal(res.headers.get("Cache-Control"), "no-store");
	assert.equal(res.headers.get("Content-Type"), "application/json");
	return { status: res.status, body: await res.json() };
}
const send = (clientId, changes = {}) => call(clientId, "POST", "/v1/observations", { ...sample, ...changes });
const devices = async () => (await call(CODEX, "GET", `/v1/devices?nonce=${nonce}`)).body.devices;

test("Codex reads exactly the agreed structure for both computers", async () => {
	assert.deepEqual(await send(HOME), { status: 200, body: { version: 1, device: "home", sequence: 1 } });
	assert.equal((await send(SECOND, { session: session(2), overrides: [] })).body.device, "second");
	const res = await call(CODEX, "GET", `/v1/devices?nonce=${nonce}`);
	assert.equal(res.status, 200);
	assert.deepEqual(res.body, {
		version: 1, nonce,
		devices: [
			{ device: "home", ageSeconds: 0, ...sample },
			{ device: "second", ageSeconds: 0, ...sample, session: session(2), overrides: [] },
		],
	});
});

test("no devices is an empty list", async () => assert.deepEqual(await devices(), []));

test("each identity can only do its own job", async () => {
	assert.equal((await send(CODEX)).status, 403);
	assert.equal((await call(HOME, "GET", `/v1/devices?nonce=${nonce}`)).status, 403);
	for (const id of [CODEX, HOME, SECOND]) assert.equal((await call(id, "GET", `/v1/health?nonce=${nonce}`)).status, 200);
	assert.equal((await send("stranger.access")).status, 403);
	assert.equal((await call(CODEX, "DELETE", "/v1/devices")).status, 405);
	assert.equal((await call(CODEX, "GET", "/v1/devices?nonce=BAD")).status, 400);
	assert.equal((await call(CODEX, "GET", "/constructor")).status, 404);
});

test("health works, and nobody becomes a device, when Phase 2 settings are missing", async () => {
	const { DB, DEVICE_HOME_CLIENT_ID, DEVICE_SECOND_CLIENT_ID, ...phase1 } = env;
	assert.equal((await call(CODEX, "GET", `/v1/health?nonce=${nonce}`, undefined, phase1)).status, 200);
	assert.equal((await call(undefined, "POST", "/v1/observations", sample, phase1)).status, 403);
	assert.equal((await call(CODEX, "GET", `/v1/devices?nonce=${nonce}`, undefined, phase1)).status, 503);
});

test("replayed and out-of-order observations are refused", async () => {
	assert.equal((await send(HOME, { sequence: 5 })).status, 200);
	assert.equal((await send(HOME, { sequence: 5 })).status, 409);
	assert.equal((await send(HOME, { sequence: 4, Life: 1 })).status, 409);
	assert.equal((await send(HOME, { sequence: 7 })).status, 200);
	assert.deepEqual((await devices()).map((d) => [d.sequence, d.Life]), [[7, 2571]]);
});

test("a replaced session cannot come back, and its data is erased", async () => {
	await send(HOME, { sequence: 9 });
	assert.equal((await send(HOME, { session: session(3) })).status, 200);
	assert.equal((await send(HOME, { sequence: 10 })).status, 409);
	assert.deepEqual((await devices()).map((d) => d.session), [session(3)]);
	const kept = await env.DB.prepare("SELECT COUNT(*) AS n FROM observations WHERE body IS NOT NULL").first("n");
	assert.equal(kept, 1);
});

test("simultaneous copies of one observation are stored once", async () => {
	const results = await Promise.all(Array.from({ length: 5 }, () => send(HOME)));
	assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409, 409]);
});

test("observations expire after 60 seconds", async () => {
	await send(HOME);
	const start = Date.now();
	mock.timers.enable({ apis: ["Date"], now: start + 58_000 });
	try {
		assert.ok([57, 58].includes((await devices())[0].ageSeconds));
		mock.timers.setTime(start + 60_001);
		assert.deepEqual(await devices(), []);
	} finally {
		mock.timers.reset();
	}
});

const bad = {
	"a claimed device name": { device: "second" }, "a file path": { path: "C:\\Users\\x" }, "a missing field": { Life: undefined },
	"a stat that is text": { Life: "2571" }, "a null stat": { Spirit: null }, "a fractional sequence": { sequence: 1.5 },
	"sequence zero": { sequence: 0 }, "an upper-case session": { session: "A".repeat(32) }, "level 101": { level: 101 },
	"a path as monster id": { overrides: [{ id: "C:/Users/x", cost: 1, pobCost: 1 }] },
	"an extra override field": { overrides: [{ ...sample.overrides[0], name: "x" }] },
	"overrides that are not a list": { overrides: {} },
};
for (const [name, change] of Object.entries(bad)) {
	test(`refuses ${name}`, async () => {
		assert.equal((await send(HOME, change)).status, 400);
		assert.deepEqual(await devices(), []);
	});
}

test("refuses bodies that are not one small JSON object", async () => {
	for (const body of ["", "[]", "null", "{", JSON.stringify({ ...sample, pad: "x".repeat(40_000) })]) {
		assert.equal((await call(HOME, "POST", "/v1/observations", body)).status, 400);
	}
});
