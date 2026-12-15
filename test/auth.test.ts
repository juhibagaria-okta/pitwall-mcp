import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWK } from "jose";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config/okta.js";
import { __clearJwksCache, __setKeyResolverOverride } from "../src/auth/jwt.js";

interface Org { issuer: string; kid: string; priv: CryptoKey; jwk: JWK }
const orgs: Record<string, Org> = {};

async function makeOrg(name: string, orgUrl: string, asId: string): Promise<Org> {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: `${name}-kid`, alg: "RS256", use: "sig" };
  return { issuer: `${orgUrl}/oauth2/${asId}`, kid: jwk.kid!, priv: privateKey, jwk };
}

const baseEnv = (o: { url: string; id: string; aud: string }) => ({
  OKTA_ORG_URL: o.url,
  OKTA_AUTH_SERVER_ID: o.id,
  OKTA_AUDIENCE: o.aud,
  MCP_PUBLIC_URL: "https://pitwall.example.com",
});

const sign = (org: Org, claims: Record<string, unknown>, opts: { aud?: string; iss?: string; exp?: string } = {}) =>
  new SignJWT({ cid: "agent-1", ...claims })
    .setProtectedHeader({ alg: "RS256", kid: org.kid })
    .setSubject("user@example.com")
    .setIssuer(opts.iss ?? org.issuer)
    .setAudience(opts.aud ?? "api://pitwall-mcp")
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? "5m")
    .sign(org.priv);

const rpc = (method: string, params: unknown = {}, id = 1) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const post = (app: ReturnType<typeof createApp>, body: string, token?: string) =>
  app.request("/mcp", {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });

beforeAll(async () => {
  orgs.a = await makeOrg("a", "https://org-a.okta.com", "ausA");
  orgs.b = await makeOrg("b", "https://org-b.okta.com", "ausB");
  __setKeyResolverOverride((issuer) => {
    const o = Object.values(orgs).find((x) => x.issuer === issuer);
    return o ? createLocalJWKSet({ keys: [o.jwk] }) : undefined;
  });
});
beforeEach(() => __clearJwksCache());

const appA = () => createApp(loadConfig(baseEnv({ url: "https://org-a.okta.com", id: "ausA", aud: "api://pitwall-mcp" })));
const appB = () => createApp(loadConfig(baseEnv({ url: "https://org-b.okta.com", id: "ausB", aud: "api://pitwall-mcp" })));

describe("metadata & health", () => {
  it("serves RFC 9728 metadata on both paths", async () => {
    for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const body = await (await appA().request(p)).json();
      expect(body).toEqual({
        resource: "https://pitwall.example.com/mcp",
        authorization_servers: ["https://org-a.okta.com/oauth2/ausA"],
        scopes_supported: ["pitwall:read", "pitwall:telemetry:read", "pitwall:strategy:simulate"],
        bearer_methods_supported: ["header"],
      });
    }
  });
  it("health is unauthenticated and exposes no secrets", async () => {
    const body = await (await appA().request("/health")).json();
    expect(body).toEqual({
      status: "ok",
      oktaIssuer: "https://org-a.okta.com/oauth2/ausA",
      audience: "api://pitwall-mcp",
      resourceUrl: "https://pitwall.example.com/mcp",
    });
  });
});

describe("authentication", () => {
  it("401 with resource_metadata challenge when token missing", async () => {
    const res = await post(appA(), rpc("tools/list"));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      'Bearer resource_metadata="https://pitwall.example.com/.well-known/oauth-protected-resource"',
    );
  });
  it("401 on garbage token", async () => {
    expect((await post(appA(), rpc("tools/list"), "not-a-jwt")).status).toBe(401);
  });
  it("401 on wrong audience", async () => {
    const t = await sign(orgs.a, { scp: ["pitwall:read"] }, { aud: "api://other" });
    expect((await post(appA(), rpc("tools/list"), t)).status).toBe(401);
  });
  it("401 on expired token", async () => {
    const t = await sign(orgs.a, { scp: ["pitwall:read"] }, { exp: "-1m" });
    expect((await post(appA(), rpc("tools/list"), t)).status).toBe(401);
  });
  it("accepts a valid token and lists all four tools", async () => {
    const t = await sign(orgs.a, { scp: "pitwall:read" });
    const res = await post(appA(), rpc("tools/list"), t);
    expect(res.status).toBe(200);
    const json: any = await res.json();
    expect(json.result.tools.map((x: any) => x.name).sort()).toEqual([
      "get_driver_telemetry", "get_race_control_feed", "get_session_overview", "simulate_undercut_window",
    ]);
  });
  it("enforces OKTA_ALLOWED_CLIENT_IDS", async () => {
    const app = createApp(
      loadConfig({ ...baseEnv({ url: "https://org-a.okta.com", id: "ausA", aud: "api://pitwall-mcp" }), OKTA_ALLOWED_CLIENT_IDS: "someone-else" }),
    );
    const t = await sign(orgs.a, { scp: ["pitwall:read"] });
    expect((await post(app, rpc("tools/list"), t)).status).toBe(401);
  });
});

describe("scope enforcement", () => {
  it("403 insufficient_scope for tools/call without the tool's scope", async () => {
    const t = await sign(orgs.a, { scp: ["pitwall:read"] });
    const res = await post(appA(), rpc("tools/call", { name: "get_driver_telemetry", arguments: { driver_number: 1 } }), t);
    expect(res.status).toBe(403);
    const h = res.headers.get("www-authenticate")!;
    expect(h).toContain('error="insufficient_scope"');
    expect(h).toContain('scope="pitwall:telemetry:read"');
  });
  it("runs the strategy tool with the right scope (pure calc, no upstream)", async () => {
    const t = await sign(orgs.a, { scp: ["pitwall:strategy:simulate"] });
    const res = await post(
      appA(),
      rpc("tools/call", { name: "simulate_undercut_window", arguments: { gap_to_rival_s: 1.5 } }),
      t,
    );
    expect(res.status).toBe(200);
    const json: any = await res.json();
    const out = JSON.parse(json.result.content[0].text);
    expect(["UNDERCUT", "OVERCUT", "STAY_OUT"]).toContain(out.recommendation);
    expect(out.radio).toBeTruthy();
  });
});

describe("switching Okta orgs", () => {
  it("each issuer only accepts its own tokens", async () => {
    const ta = await sign(orgs.a, { scp: ["pitwall:read"] });
    const tb = await sign(orgs.b, { scp: ["pitwall:read"] });
    expect((await post(appA(), rpc("tools/list"), ta)).status).toBe(200);
    expect((await post(appB(), rpc("tools/list"), tb)).status).toBe(200);
    expect((await post(appA(), rpc("tools/list"), tb)).status).toBe(401);
    expect((await post(appB(), rpc("tools/list"), ta)).status).toBe(401);
  });
  it("health reflects the active org", async () => {
    expect((await (await appB().request("/health")).json() as any).oktaIssuer).toBe("https://org-b.okta.com/oauth2/ausB");
  });
});

describe("config", () => {
  const env = baseEnv({ url: "https://org-a.okta.com", id: "ausA", aud: "x" });
  it("refuses AUTH_BYPASS_LOCAL in production", () => {
    expect(() => loadConfig({ ...env, NODE_ENV: "production", AUTH_BYPASS_LOCAL: "true" })).toThrow(/production/);
  });
  it("falls back through VERCEL_URL / RENDER_EXTERNAL_URL / localhost", () => {
    const { MCP_PUBLIC_URL: _, ...rest } = env;
    expect(loadConfig({ ...rest, VERCEL_URL: "app.vercel.app" }).publicUrl).toBe("https://app.vercel.app");
    expect(loadConfig({ ...rest, RENDER_EXTERNAL_URL: "https://app.onrender.com/" }).publicUrl).toBe("https://app.onrender.com");
    expect(loadConfig({ ...rest, PORT: "4000" }).publicUrl).toBe("http://localhost:4000");
  });
  it("bypass mode uses x-mock-scopes", async () => {
    const app = createApp(loadConfig({ ...env, AUTH_BYPASS_LOCAL: "true" }));
    const res = await app.request("/mcp", {
      method: "POST",
      body: rpc("tools/call", { name: "get_race_control_feed", arguments: {} }),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-mock-scopes": "pitwall:strategy:simulate" },
    });
    expect(res.status).toBe(403);
  });
});
