import { createRemoteJWKSet, jwtVerify } from "jose";

export { DeviceHub } from "./hub.js";

const NONCE = /^[0-9a-f]{48}$/;
const SETTINGS = ["ALLOWED_HOST", "TEAM_DOMAIN", "POLICY_AUD", "SERVICE_TOKEN_CLIENT_ID"];
// Cloudflare does not check a token again once a connection is open, so each PC has to sign in again this often.
const MAX_CONNECTION_MS = 60 * 60_000;

let jwks;
let jwksDomain;

// Reused between requests so jose can cache Access's signing keys.
function accessKeys(teamDomain) {
	if (jwksDomain !== teamDomain) {
		jwks = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", teamDomain));
		jwksDomain = teamDomain;
	}
	return jwks;
}

function reply(status, body, headers = {}) {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			...headers,
		},
	});
}

// Who Access says is calling: { role: "reader" }, { role: "device", device, clientId, expires }, or null.
// Access puts the service token's Client ID in the signed token, so a caller cannot choose its own identity.
async function identify(request, env) {
	const token = request.headers.get("Cf-Access-Jwt-Assertion");
	if (!token) return null;
	let payload;
	try {
		({ payload } = await jwtVerify(token, accessKeys(env.TEAM_DOMAIN), {
			algorithms: ["RS256"],
			issuer: env.TEAM_DOMAIN,
			audience: env.POLICY_AUD,
			requiredClaims: ["exp"],
		}));
	} catch {
		return null;
	}
	const clientId = payload.common_name;
	if (payload.type !== "app" || typeof clientId !== "string" || !clientId) return null;
	if (clientId === env.SERVICE_TOKEN_CLIENT_ID) return { role: "reader" };
	const device = Object.entries(deviceClientIds(env)).find(([, id]) => id === clientId)?.[0];
	return device ? { role: "device", device, clientId, expires: payload.exp * 1000 } : null;
}

const deviceClientIds = (env) => ({ home: env.DEVICE_HOME_CLIENT_ID, second: env.DEVICE_SECOND_CLIENT_ID });

// One hub holds both PCs' connections.
const hub = (env) => env.DEVICE_HUB.get(env.DEVICE_HUB.idFromName("hub"));

// The nonce, or null unless it is the only query parameter and well formed.
function readNonce(url) {
	const params = [...url.searchParams];
	return params.length === 1 && params[0][0] === "nonce" && NONCE.test(params[0][1]) ? params[0][1] : null;
}

const ROUTES = {
	"/v1/health": {
		method: "GET",
		roles: ["reader", "device"],
		async handle({ url }) {
			const nonce = readNonce(url);
			return nonce ? reply(200, { version: 1, nonce }) : reply(400, { error: "invalid_nonce" });
		},
	},
	"/v1/devices": {
		method: "GET",
		roles: ["reader"],
		async handle({ url, env }) {
			const nonce = readNonce(url);
			if (!nonce) return reply(400, { error: "invalid_nonce" });
			// The hub gets the current Client IDs each time, so removing one here cuts off its open connection too.
			const response = await hub(env).fetch("https://hub/read", { method: "POST", body: JSON.stringify(deviceClientIds(env)) });
			if (!response.ok) throw new Error("hub failed");
			return reply(200, { version: 1, nonce, devices: await response.json() });
		},
	},
	"/v1/connect": {
		method: "GET",
		roles: ["device"],
		async handle({ request, env, caller }) {
			if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
				return reply(426, { error: "upgrade_required" }, { Upgrade: "websocket" });
			}
			const expires = Math.min(caller.expires, Date.now() + MAX_CONNECTION_MS);
			return hub(env).fetch("https://hub/connect", {
				headers: { Upgrade: "websocket", "X-Connection": JSON.stringify({ device: caller.device, clientId: caller.clientId, expires }) },
			});
		},
	},
};

export default {
	async fetch(request, env) {
		if (SETTINGS.some((name) => !env[name])) return reply(500, { error: "not_configured" });

		const url = new URL(request.url);
		if (url.protocol !== "https:" || url.host !== env.ALLOWED_HOST) return reply(403, { error: "forbidden" });
		const caller = await identify(request, env);
		if (!caller) return reply(403, { error: "forbidden" });

		const route = Object.hasOwn(ROUTES, url.pathname) ? ROUTES[url.pathname] : null;
		if (!route) return reply(404, { error: "not_found" });
		if (request.method !== route.method) return reply(405, { error: "method_not_allowed" }, { Allow: route.method });
		if (!route.roles.includes(caller.role)) return reply(403, { error: "forbidden" });
		try {
			return await route.handle({ request, url, env, caller });
		} catch {
			return reply(503, { error: "unavailable" });
		}
	},
};
