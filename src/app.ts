import { Hono, type Context } from "hono";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { SCOPES_SUPPORTED, type PitwallConfig } from "./config/okta.js";
import { AuthError, mockAuth, requireScope, verifyBearer, type AuthContext } from "./auth/jwt.js";
import { createPitwallServer, TOOL_SCOPES } from "./tools/index.js";

function challenge(config: PitwallConfig, err: AuthError): Response {
  const parts = [`resource_metadata="${config.resourceMetadataUrl}"`];
  if (err.status === 401) {
    if (err.code === "invalid_token" && err.message) parts.push(`error="invalid_token"`);
  } else {
    parts.push(`error="insufficient_scope"`);
    if (err.scope) parts.push(`scope="${err.scope}"`);
  }
  return new Response(JSON.stringify({ error: err.code, error_description: err.message }), {
    status: err.status,
    headers: { "content-type": "application/json", "www-authenticate": `Bearer ${parts.join(", ")}` },
  });
}

async function authenticate(c: Context, config: PitwallConfig): Promise<AuthContext> {
  if (config.authBypassLocal) return mockAuth(c.req.header("x-mock-scopes"));
  const h = c.req.header("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) throw new AuthError("Missing bearer token", 401, "invalid_request");
  return verifyBearer(m[1], config);
}

export function createApp(config: PitwallConfig): Hono {
  const app = new Hono();

  app.get("/health", (c) =>
    c.json({
      status: "ok",
      oktaIssuer: config.oktaIssuer,
      audience: config.oktaAudience,
      resourceUrl: config.resourceUrl,
    }),
  );

  const metadata = (c: Context) =>
    c.json({
      resource: config.resourceUrl,
      authorization_servers: [config.oktaIssuer],
      scopes_supported: SCOPES_SUPPORTED,
      bearer_methods_supported: ["header"],
    });
  app.get("/.well-known/oauth-protected-resource", metadata);
  app.get("/.well-known/oauth-protected-resource/mcp", metadata);

  app.all("/mcp", async (c) => {
    let auth: AuthContext;
    try {
      auth = await authenticate(c, config);
    } catch (e) {
      if (e instanceof AuthError) return challenge(config, e);
      throw e;
    }

    // Stateless transport: only POST is meaningful (no SSE streams / sessions to resume).
    if (c.req.method !== "POST") {
      return c.json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server)" }, id: null }, 405, {
        allow: "POST",
      });
    }

    let body: unknown;
    try {
      body = await c.req.raw.clone().json();
    } catch {
      return c.json({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null }, 400);
    }

    // Per-tool scope enforcement -> HTTP 403 insufficient_scope.
    const msgs = Array.isArray(body) ? body : [body];
    for (const m of msgs as any[]) {
      if (m?.method === "tools/call") {
        const required = TOOL_SCOPES[m?.params?.name];
        if (required) {
          try {
            requireScope(auth, required);
          } catch (e) {
            return challenge(config, e as AuthError);
          }
        }
      }
    }

    // New server + transport per request: no in-memory session state.
    const server = createPitwallServer();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw, {
        parsedBody: body,
        authInfo: {
          token: "",
          clientId: auth.cid ?? "",
          scopes: auth.scopes,
          extra: { sub: auth.sub, act: auth.act },
        },
      });
    } finally {
      // Close after the response body has been produced.
      queueMicrotask(() => void server.close().catch(() => {}));
    }
  });

  return app;
}
