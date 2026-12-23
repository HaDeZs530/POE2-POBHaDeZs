import assert from "node:assert/strict";
import { before, test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import worker from "../src/index.js";

const env = {
	ALLOWED_HOST: "bridge.example.com",
	TEAM_DOMAIN: "https://team.cloudflareaccess.com",
	POLICY_AUD: "test-aud",
	SERVICE_TOKEN_CLIENT_ID: "test-client.access",
};
const nonce = "0123456789abcdef".repeat(3);
const health = `https://${env.ALLOWED_HOST}/v1/health?nonce=${nonce}`;
let accessKey, otherKey;

before(async () => {
	accessKey = await generateKeyPair("RS256");
	otherKey = await generateKeyPair("RS256");
	const jwk = { ...(await exportJWK(accessKey.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
	globalThis.fetch = async (url) => {
		assert.equal(String(url), `${env.TEAM_DOMAIN}/cdn-cgi/access/certs`);
		return Response.json({ keys: [jwk] });
	};
});

function sign({ claims = {}, iss = env.TEAM_DOMAIN, aud = env.POLICY_AUD, exp = "5m", key = accessKey } = {}) {
	return new SignJWT({ type: "app", common_name: env.SERVICE_TOKEN_CLIENT_ID, sub: "", ...claims })
		.setProtectedHeader({ alg: "RS256", kid: "k1" })
		.setIssuer(iss).setAudience([aud]).setIssuedAt().setExpirationTime(exp).sign(key.privateKey);
}

async function call(url, { token, method = "GET", settings = env, headers = {} } = {}) {
	if (token) headers = { ...headers, "Cf-Access-Jwt-Assertion": token };
	const res = await worker.fetch(new Request(url, { method, headers }), settings);
	assert.equal(res.headers.get("Cache-Control"), "no-store");
	assert.equal(res.headers.get("Content-Type"), "application/json");
	assert.equal(res.headers.get("Location"), null);
	return res;
}

test("returns the nonce to the service token", async () => {
	const res = await call(health, { token: await sign() });
	assert.equal(res.status, 200);
	assert.equal(await res.text(), JSON.stringify({ version: 1, nonce }));
});

test("rejects requests without a valid Access token", async () => {
	assert.equal((await call(health)).status, 403);
	assert.equal((await call(health, { token: "not.a.jwt" })).status, 403);
	// Credentials that reach the Worker directly prove nothing; only Access's signature does.
	const headers = { "CF-Access-Client-Id": env.SERVICE_TOKEN_CLIENT_ID, "CF-Access-Client-Secret": "x" };
	assert.equal((await call(health, { headers })).status, 403);
});

const badTokens = {
	"another signing key": () => sign({ key: otherKey }),
	"another application": () => sign({ aud: "other-aud" }),
	"another issuer": () => sign({ iss: "https://other.cloudflareaccess.com" }),
	"an expired token": () => sign({ exp: "-5m" }),
	"another service token": () => sign({ claims: { common_name: "other.access" } }),
	"a signed-in person": () => sign({ claims: { common_name: undefined, sub: "u1", email: "a@example.com" } }),
	"a global session token": () => sign({ claims: { type: "org" } }),
};
for (const [name, make] of Object.entries(badTokens)) {
	test(`rejects ${name}`, async () => {
		assert.equal((await call(health, { token: await make() })).status, 403);
	});
}

test("rejects other hostnames and plain HTTP even with a valid token", async () => {
	const token = await sign();
	assert.equal((await call(health.replace(env.ALLOWED_HOST, "codex-bridge.x.workers.dev"), { token })).status, 403);
	assert.equal((await call(health.replace("https:", "http:"), { token })).status, 403);
});

test("fails closed when a setting is missing", async () => {
	for (const name of Object.keys(env)) {
		const res = await call(health, { token: await sign(), settings: { ...env, [name]: undefined } });
		assert.equal(res.status, 500);
	}
});

test("rejects bad nonces, methods and paths", async () => {
	const token = await sign();
	const base = `https://${env.ALLOWED_HOST}/v1/health`;
	const bad = ["", "?nonce=", `?nonce=${nonce.toUpperCase()}`, `?nonce=${nonce.slice(1)}`, `?nonce=${nonce}0`,
		`?nonce=${nonce}%0A`, `?nonce=${nonce}&nonce=${nonce}`, `?nonce=${nonce}&x=1`];
	for (const query of bad) assert.equal((await call(base + query, { token })).status, 400, query);
	assert.equal((await call(health, { token, method: "POST" })).status, 405);
	assert.equal((await call(health.replace("/v1/health", "/"), { token })).status, 404);
});
