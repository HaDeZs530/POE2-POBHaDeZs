import { createRemoteJWKSet, jwtVerify } from "jose";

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

// True only for a token that Access issued for this application to our service token.
async function isAuthorized(request, env) {
	const token = request.headers.get("Cf-Access-Jwt-Assertion");
	if (!token) return false;
	try {
		const { payload } = await jwtVerify(token, accessKeys(env.TEAM_DOMAIN), {
			algorithms: ["RS256"],
			issuer: env.TEAM_DOMAIN,
			audience: env.POLICY_AUD,
			requiredClaims: ["exp"],
		});
		return payload.type === "app" && payload.common_name === env.SERVICE_TOKEN_CLIENT_ID;
	} catch {
		return false;
	}
}

export default {
	async fetch(request, env) {
		if (SETTINGS.some((name) => !env[name])) return reply(500, { error: "not_configured" });

		const url = new URL(request.url);
		if (url.protocol !== "https:" || url.host !== env.ALLOWED_HOST) return reply(403, { error: "forbidden" });
		if (!(await isAuthorized(request, env))) return reply(403, { error: "forbidden" });

		if (url.pathname !== "/v1/health") return reply(404, { error: "not_found" });
		if (request.method !== "GET") return reply(405, { error: "method_not_allowed" }, { Allow: "GET" });

		const params = [...url.searchParams];
		if (params.length !== 1 || params[0][0] !== "nonce" || !NONCE.test(params[0][1])) {
			return reply(400, { error: "invalid_nonce" });
		}
		return reply(200, { version: 1, nonce: params[0][1] });
	},
};
