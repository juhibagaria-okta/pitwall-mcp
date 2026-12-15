# Pitwall MCP

Formula 1 race engineering MCP server (TypeScript, Hono, stateless Streamable HTTP), protected as an OAuth 2.1 Protected Resource with **Okta Cross App Access (XAA)**. It only validates Bearer JWTs; there is no login UI, `/authorize` or `/token`.

Tools: `get_session_overview`, `get_race_control_feed` (`pitwall:read`), `get_driver_telemetry` (`pitwall:telemetry:read`), `simulate_undercut_window` (`pitwall:strategy:simulate`). Data: OpenF1 and Jolpica-Ergast.

## 1. Where Okta config lives & switching Okta orgs

All Okta settings are parsed and validated (zod) in [`src/config/okta.ts`](src/config/okta.ts) from environment variables:

| Env key | Okta Admin Console location |
|---|---|
| `OKTA_ORG_URL` | Your org URL (top-right of the console) |
| `OKTA_AUTH_SERVER_ID` | **Security → API → Authorization Servers** → the `aus…` ID in the Issuer URI |
| `OKTA_ISSUER` (optional) | Same screen → Settings → *Issuer*. Default `${OKTA_ORG_URL}/oauth2/${OKTA_AUTH_SERVER_ID}` |
| `OKTA_AUDIENCE` | Same screen → Settings → *Audience* (the expected `aud`) |
| `OKTA_ALLOWED_CLIENT_IDS` (optional) | **Directory → AI Agents** → agent → Client ID (`cid` claim) |
| `OKTA_JWKS_CACHE_TTL_MS` | n/a (JWKS cache lifetime; cache is keyed by issuer) |

Also create the scopes `pitwall:read`, `pitwall:telemetry:read`, `pitwall:strategy:simulate` on that authorization server.

Switch orgs by swapping env files:

```bash
cp .env.okta-org-a.example .env.okta-org-a   # fill in
cp .env.okta-org-b.example .env.okta-org-b   # fill in
npm run dev:org-a    # or dev:org-b
curl localhost:3001/health   # confirms oktaIssuer / audience / resourceUrl
```

## 2. Running locally & testing

```bash
npm install
cp .env.example .env     # edit
npm run dev              # http://localhost:3000
npm test                 # mocked-JWKS unit tests
```

No Okta tenant yet? Set `AUTH_BYPASS_LOCAL=true` (never allowed in production) and pass scopes in a header:

```bash
curl -s localhost:3000/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -H 'x-mock-scopes: pitwall:strategy:simulate' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"simulate_undercut_window","arguments":{"gap_to_rival_s":1.8}}}'
```

**MCP Inspector:** `npx @modelcontextprotocol/inspector`, choose *Streamable HTTP*, URL `http://localhost:3000/mcp`. With bypass on, add the header `x-mock-scopes: pitwall:read pitwall:telemetry:read pitwall:strategy:simulate`; otherwise paste a real access token as the Bearer token.

**Okta `xaa.dev`:** run the server on a public HTTPS URL (deploy, or a tunnel with `MCP_PUBLIC_URL` set to it), use `https://<host>/mcp` as the resource in the xaa.dev test client, and make sure your authorization server issues tokens with that `aud`.

Behaviour: no/invalid token → `401` + `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource"`; valid token missing a tool's scope on `tools/call` → `403` with `error="insufficient_scope"`.

## 3. Deploying: Render vs. Vercel

Set the same Okta variables on both (`OKTA_ORG_URL`, `OKTA_AUTH_SERVER_ID`, `OKTA_AUDIENCE`, optional `OKTA_ALLOWED_CLIENT_IDS`), plus `NODE_ENV=production`. Do **not** set `AUTH_BYPASS_LOCAL`.

- **Render** (Web Service): Build `npm install`, Start `npm start`. Render provides `PORT` and `RENDER_EXTERNAL_URL` automatically; set `MCP_PUBLIC_URL` only for a custom domain.
- **Vercel**: import the repo; `api/index.ts` + `vercel.json` rewrites route `/mcp`, `/health` and `/.well-known/oauth-protected-resource[/mcp]`. `VERCEL_URL` is the per-deployment hostname, so **set `MCP_PUBLIC_URL` to your stable production domain**.

After deploy, update Okta: 
1. Authorization server **Audience** (and `OKTA_AUDIENCE`) to match, e.g. `https://<host>/mcp` if you use the URL form.
2. In **Directory → AI Agents**, register/point the agent at resource `https://<host>/mcp`.
3. Verify with `curl https://<host>/health` and `curl https://<host>/.well-known/oauth-protected-resource`.
