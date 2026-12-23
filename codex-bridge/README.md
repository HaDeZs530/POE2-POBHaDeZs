# Codex bridge

A Cloudflare Worker behind Cloudflare Access. It passes a few read-only numbers from Path of Building on two PCs to Codex.

| Request | Who | Answer |
| --- | --- | --- |
| `GET /v1/health?nonce=<48 lowercase hex characters>` | Codex or a PC | `{"version":1,"nonce":"<same nonce>"}` |
| `GET /v1/devices?nonce=<48 lowercase hex characters>` | Codex | Version, nonce and `devices`: each PC heard from in the last 60 seconds |
| `POST /v1/observations` | A PC | Stores that PC's latest numbers. 409 for a replayed or out-of-order message |

The PC side is in [tools/pob-companion](../tools/pob-companion/README.md). The Worker names the PC from its token, never from the message. Only the latest message from each PC is kept; one older than 60 seconds is never returned, but stays in the database until the next replaces it.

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

## Database

A D1 database called `codex-bridge`, bound as `DB`. Its ID in `wrangler.jsonc` is not a secret. Create the tables with `npx wrangler d1 migrations apply codex-bridge --remote`.

## Check

```
npm ci
npm test
BRIDGE_HOST=<custom domain> npm run smoke
```

The smoke test also runs its authenticated checks when `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are set in the environment. It never prints them.

## Roll back

- Stop access at once: delete the service token in Zero Trust. Each PC and Codex has its own, so one can be cut off alone.
- Return to an earlier version: `npx wrangler rollback <version id>`.
- Remove everything: detach the custom domain, delete the Worker, the D1 database, then the Access application and service tokens.
