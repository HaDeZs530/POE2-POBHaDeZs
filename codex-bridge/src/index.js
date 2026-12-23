import { createRemoteJWKSet, jwtVerify } from "jose";
import { currentObservations, readObservation, storeObservation } from "./observations.js";

const NONCE = /^[0-9a-f]{48}$/;
const SETTINGS = ["ALLOWED_HOST", "TEAM_DOMAIN", "POLICY_AUD", "SERVICE_TOKEN_CLIENT_ID"];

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

// Who Access says is calling: { role: "reader" }, { role: "device", device }, or null.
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
	if (clientId === env.DEVICE_HOME_CLIENT_ID) return { role: "device", device: "home" };
	if (clientId === env.DEVICE_SECOND_CLIENT_ID) return { role: "device", device: "second" };
	return null;
}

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
			return reply(200, { version: 1, nonce, devices: await currentObservations(env.DB, Date.now()) });
		},
	},
	"/v1/observations": {
		method: "POST",
		roles: ["device"],
		async handle({ request, env, caller }) {
			const observation = await readObservation(request);
			if (!observation) return reply(400, { error: "invalid_observation" });
			const stored = await storeObservation(env.DB, caller.device, observation, Date.now());
			if (!stored) return reply(409, { error: "out_of_order" });
			return reply(200, { version: 1, device: caller.device, sequence: observation.sequence });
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
