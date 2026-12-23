# Codex bridge

A Cloudflare Worker behind Cloudflare Access. It passes a few read-only numbers from Path of Building on two PCs to Codex.

| Request | Who | Answer |
| --- | --- | --- |
| `GET /v1/health?nonce=<48 lowercase hex characters>` | Codex or a PC | `{"version":1,"nonce":"<same nonce>"}` |
| `GET /v1/devices?nonce=<48 lowercase hex characters>` | Codex | Version, nonce and `devices`: each PC that answered. `[]` when none did |
| `GET /v1/connect` (WebSocket) | A PC | An open connection that waits for questions |

The PC side is in [tools/pob-companion](../tools/pob-companion/README.md). Each PC opens one outgoing connection. When Codex asks for `/v1/devices`, a Durable Object (`src/hub.js`) sends every connected PC a question with a new random ID and waits up to 9 seconds. An answer counts once, before that deadline, on the connection it was asked on.

- Build data is never stored or logged. It passes through memory only while Codex waits.
- The PC's name comes from its token, never from its message.
- A connection lasts an hour at most, or until the Access session ends if that is sooner. Then the PC signs in again.

Clients send the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers. Access checks them at the edge and passes the Worker a signed token. The Worker verifies that token itself and only accepts one issued for this application to a service token it knows.

## Settings

This repository is public. Set these on the Worker as secrets (`npx wrangler secret put <NAME>`). The Worker refuses every request until the first four exist. Each PC works once its own setting exists.

| Name | Value |
| --- | --- |
| `ALLOWED_HOST` | The custom domain, without `https://` |
| `TEAM_DOMAIN` | `https://<team>.cloudflareaccess.com` |
| `POLICY_AUD` | The Access application's audience tag |
| `SERVICE_TOKEN_CLIENT_ID` | Client ID of Codex's service token |
| `DEVICE_HOME_CLIENT_ID` | Client ID of the `home` PC's service token |
| `DEVICE_SECOND_CLIENT_ID` | Client ID of the `second` PC's service token |

A Client Secret never belongs on the Worker or in this repository. Only the client holds it.

## Access application

- Self-hosted application covering the whole custom domain, with no path.
- One policy: action **Service Auth**, including only the three service tokens.
- 401 response for Service Auth policies turned on, so denied requests are not redirected to a login page.

Create the Access application before attaching the custom domain. Keep `workers_dev` and `preview_urls` off.

## Check

```
npm ci
npm test
BRIDGE_HOST=<custom domain> npm run smoke
```

The smoke test also runs its authenticated checks when `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are set in the environment. It never prints them.

## Turn off

- One PC, at once: delete `DEVICE_HOME_CLIENT_ID` or `DEVICE_SECOND_CLIENT_ID`. Its open connection is never asked again. Deleting only its service token in Zero Trust stops new connections, but one already open can last up to an hour.
- Both PCs: delete both settings. `/v1/health` keeps working and `/v1/devices` returns `[]`.
- Codex: delete its service token in Zero Trust.
- Everything: detach the custom domain, delete the Worker, then the Access application and service tokens.

`wrangler rollback` cannot go back past the version that added the Durable Object. Use the steps above, or deploy a fix.
