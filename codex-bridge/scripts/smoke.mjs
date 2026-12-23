// Checks the live endpoint. Prints statuses only, never credentials.
// Needs BRIDGE_HOST. CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET add the authenticated checks.
import { randomBytes } from "node:crypto";

const { BRIDGE_HOST: host, CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret } = process.env;
if (!host || !/^[a-z0-9.-]+$/.test(host)) throw new Error("Set BRIDGE_HOST to the bare hostname");

const nonce = randomBytes(24).toString("hex");
const url = `https://${host}/v1/health?nonce=${nonce}`;
const get = (target, headers = {}) => fetch(target, { headers, redirect: "manual" });
const denied = (res) => [401, 403].includes(res.status) && !res.headers.has("location");
let failed = false;

function report(name, ok, detail) {
	if (!ok) failed = true;
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}  (${detail})`);
}

let res = await get(url);
report("anonymous is denied without a redirect", denied(res), res.status);

res = await get(url, { "CF-Access-Client-Id": "invalid.access", "CF-Access-Client-Secret": "invalid" });
report("wrong credentials are denied without a redirect", denied(res), res.status);

res = await get(url, { "Cf-Access-Jwt-Assertion": "a.b.c" });
report("forged Access header is denied", denied(res), res.status);

if (id && secret) {
	const auth = { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret };
	res = await get(url, auth);
	const body = await res.text();
	const type = res.headers.get("content-type") ?? "";
	report("authenticated health check", res.status === 200 && body === JSON.stringify({ version: 1, nonce }), res.status);
	report("content type is JSON", type.startsWith("application/json"), type);
	report("response is not cached", res.headers.get("cache-control") === "no-store", res.headers.get("cache-control"));
	res = await get(`https://${host}/v1/health?nonce=BAD`, auth);
	report("bad nonce is rejected", res.status === 400, res.status);
	res = await get(`https://${host}/v1/devices?nonce=${nonce}`, auth);
	const reply = res.status === 200 ? await res.json() : {};
	report("devices can be read", reply.version === 1 && reply.nonce === nonce && Array.isArray(reply.devices), res.status);
	console.log(`INFO  PCs reporting now: ${reply.devices?.map((d) => `${d.device} (${d.ageSeconds}s ago)`).join(", ") || "none"}`);
	res = await fetch(`https://${host}/v1/observations`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: "{}", redirect: "manual" });
	report("the reader cannot write", res.status === 403, res.status);
} else {
	console.log("SKIP  authenticated checks  (credentials not set)");
}
process.exitCode = failed ? 1 : 0;
