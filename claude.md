# Pitwall MCP — Project Rules & Architecture

## Overview
Formula 1 race engineering, telemetry, and strategy remote MCP server written in TypeScript, secured as an OAuth 2.1 Protected Resource for **Okta Cross App Access (XAA / Enterprise-Managed Authorization)**.

## Core Architectural Invariants (Do Not Break)
1. **Stateless Transport Only:** Always configure `@modelcontextprotocol/sdk` `StreamableHTTPServerTransport` with `sessionIdGenerator: undefined`. Never store MCP session state in memory so the app runs identically on localhost, Render, and Vercel serverless functions.
2. **Dual-Runtime Entry Points:**
   - HTTP routing lives in a Web Standard / Hono app (`src/app.ts`).
   - `src/server.ts` serves local development and Render (`process.env.PORT`).
   - `api/index.ts` + `vercel.json` serves Vercel serverless deployments (ensure `/.well-known/oauth-protected-resource` routes cleanly).
3. **Resource Server Only:** Never add login UIs, `/authorize`, or `/token` endpoints to this server. Claude/clients authenticate against Okta and send Bearer JWTs here.

## Okta XAA & OAuth 2.1 Security Rules
- **Centralized Hot-Swappable Config:** All Okta settings must live exclusively in `src/config/okta.ts` (validated via `zod` from env vars) so switching Okta orgs only requires swapping `.env` files:
  - `OKTA_ORG_URL` (e.g., `https://dev-123456.okta.com`)
  - `OKTA_AUTH_SERVER_ID` (Custom Authorization Server ID, e.g., `aus...`)
  - `OKTA_ISSUER` (defaults to `${OKTA_ORG_URL}/oauth2/${OKTA_AUTH_SERVER_ID}`)
  - `OKTA_AUDIENCE` (expected `aud` claim)
  - `MCP_PUBLIC_URL` (auto-falls back to `VERCEL_URL`, `RENDER_EXTERNAL_URL`, or `http://localhost:${PORT}`)
  - `OKTA_ALLOWED_CLIENT_IDS` (optional comma-separated `cid` allowlist)
  - `AUTH_BYPASS_LOCAL` (boolean; throw on startup if `true` when `NODE_ENV === "production"`)
- **RFC 9728 Metadata:** `GET /.well-known/oauth-protected-resource` (and `/.well-known/oauth-protected-resource/mcp`) must return `resource`, `authorization_servers: [config.oktaIssuer]`, `scopes_supported`, and `bearer_methods_supported: ["header"]`.
- **401 / 403 Challenges:**
  - Missing/invalid JWT on `/mcp` -> HTTP `401` with `WWW-Authenticate: Bearer resource_metadata="${MCP_PUBLIC_URL}/.well-known/oauth-protected-resource"`.
  - Valid JWT missing a tool's required scope -> HTTP `403` with `error="insufficient_scope"`.
- **JWT Verification (`jose`):** Cache JWKS keyed by `oktaIssuer` (`${config.oktaIssuer}/v1/keys`). Verify signature, `iss`, `exp`, and `aud`. Extract `sub`, `cid`, `scp` (string or array), and optional XAA `act` delegation claims.

## Domain & Scopes
- Upstream APIs: `https://api.openf1.org/v1` and `https://api.jolpi.ca/ergast/f1`.
- Tool Scopes:
  - `get_session_overview` -> `pitwall:read`
  - `get_race_control_feed` -> `pitwall:read`
  - `get_driver_telemetry` -> `pitwall:telemetry:read`
  - `simulate_undercut_window` -> `pitwall:strategy:simulate`

## Conventions & Workflow
- Validate all tool inputs with `zod`.
- Keep `GET /health` unauthenticated, returning `{ status, oktaIssuer, audience, resourceUrl }` (never expose secrets).
- Run unit tests (`npm test`) after any auth, routing, or config change.