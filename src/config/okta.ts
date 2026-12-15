import { z } from "zod";

/** Scopes advertised by this resource server. */
export const SCOPES = {
  read: "pitwall:read",
  telemetry: "pitwall:telemetry:read",
  strategy: "pitwall:strategy:simulate",
} as const;
export const SCOPES_SUPPORTED: string[] = Object.values(SCOPES);

const bool = z
  .string()
  .optional()
  .transform((v) => (v ?? "").trim().toLowerCase() === "true" || v === "1");

const EnvSchema = z.object({
  NODE_ENV: z.string().optional(),
  PORT: z.coerce.number().int().positive().optional(),
  OKTA_ORG_URL: z.string().url(),
  OKTA_AUTH_SERVER_ID: z.string().min(1),
  OKTA_ISSUER: z.string().url().optional().or(z.literal("").transform(() => undefined)),
  OKTA_AUDIENCE: z.string().min(1),
  OKTA_ALLOWED_CLIENT_IDS: z.string().optional(),
  OKTA_JWKS_CACHE_TTL_MS: z.coerce.number().int().positive().default(600_000),
  MCP_PUBLIC_URL: z.string().optional(),
  VERCEL_URL: z.string().optional(),
  RENDER_EXTERNAL_URL: z.string().optional(),
  AUTH_BYPASS_LOCAL: bool,
});

export interface PitwallConfig {
  nodeEnv: string;
  port: number;
  oktaOrgUrl: string;
  oktaAuthServerId: string;
  oktaIssuer: string;
  oktaAudience: string;
  allowedClientIds: string[];
  jwksCacheTtlMs: number;
  publicUrl: string;
  /** Protected resource identifier, `${publicUrl}/mcp`. */
  resourceUrl: string;
  resourceMetadataUrl: string;
  authBypassLocal: boolean;
}

const trimSlash = (s: string) => s.replace(/\/+$/, "");
const withScheme = (s: string) => (/^https?:\/\//.test(s) ? s : `https://${s}`);

export function resolvePublicUrl(env: Record<string, string | undefined>, port: number): string {
  if (env.MCP_PUBLIC_URL) return trimSlash(withScheme(env.MCP_PUBLIC_URL));
  if (env.VERCEL_URL) return trimSlash(withScheme(env.VERCEL_URL));
  if (env.RENDER_EXTERNAL_URL) return trimSlash(withScheme(env.RENDER_EXTERNAL_URL));
  return `http://localhost:${port}`;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): PitwallConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid Okta/Pitwall configuration: ${msg}`);
  }
  const e = parsed.data;
  const nodeEnv = e.NODE_ENV ?? "development";
  if (e.AUTH_BYPASS_LOCAL && nodeEnv === "production") {
    throw new Error("AUTH_BYPASS_LOCAL=true is not allowed when NODE_ENV=production");
  }
  const port = e.PORT ?? 3000;
  const orgUrl = trimSlash(e.OKTA_ORG_URL);
  const publicUrl = resolvePublicUrl(env, port);
  return {
    nodeEnv,
    port,
    oktaOrgUrl: orgUrl,
    oktaAuthServerId: e.OKTA_AUTH_SERVER_ID,
    oktaIssuer: trimSlash(e.OKTA_ISSUER ?? `${orgUrl}/oauth2/${e.OKTA_AUTH_SERVER_ID}`),
    oktaAudience: e.OKTA_AUDIENCE,
    allowedClientIds: (e.OKTA_ALLOWED_CLIENT_IDS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    jwksCacheTtlMs: e.OKTA_JWKS_CACHE_TTL_MS,
    publicUrl,
    resourceUrl: `${publicUrl}/mcp`,
    resourceMetadataUrl: `${publicUrl}/.well-known/oauth-protected-resource`,
    authBypassLocal: e.AUTH_BYPASS_LOCAL,
  };
}
