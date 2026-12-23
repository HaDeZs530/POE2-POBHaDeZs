# Codex bridge

A Cloudflare Worker behind Cloudflare Access. It offers one authenticated health check and holds no build data.

`GET /v1/health?nonce=<48 lowercase hex characters>` returns `{"version":1,"nonce":"<same nonce>"}`.

Clients send the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers. Access checks them at the edge and passes the Worker a signed token. The Worker verifies that token itself and only accepts one issued for this application to this service token.

## Settings

This repository is public. Set these on the Worker as secrets (`npx wrangler secret put <NAME>`). The Worker refuses every request until all four exist.

| Name | Value |
| --- | --- |
| `ALLOWED_HOST` | The custom domain, without `https://` |
| `TEAM_DOMAIN` | `https://<team>.cloudflareaccess.com` |
| `POLICY_AUD` | The Access application's audience tag |
| `SERVICE_TOKEN_CLIENT_ID` | The service token's Client ID |

The Client Secret never belongs on the Worker or in this repository. Only the client holds it.

## Access application

- Self-hosted application covering the whole custom domain, with no path.
- One policy: action **Service Auth**, including only the dedicated service token.
- 401 response for Service Auth policies turned on, so denied requests are not redirected to a login page.

Create the Access application before attaching the custom domain. Keep `workers_dev` and `preview_urls` off.

## Check

```
npm ci
npm test
BRIDGE_HOST=<custom domain> npm run smoke
```

The smoke test also runs its authenticated checks when `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are set in the environment. It never prints them.

## Roll back

- Stop access at once: disable or delete the service token in Zero Trust.
- Return to an earlier version: `npx wrangler rollback <version id>`.
- Remove everything: detach the custom domain, delete the Worker, then delete the Access application and service token.
