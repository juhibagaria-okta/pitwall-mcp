import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import type { PitwallConfig } from "../config/okta.js";

export interface XaaActClaim {
  sub?: string;
  [k: string]: unknown;
}

export interface AuthContext {
  sub: string;
  cid?: string;
  scopes: string[];
  act?: XaaActClaim;
  claims: JWTPayload;
}

export class AuthError extends Error {
  constructor(
    message: string,
    public status: 401 | 403,
    public code: "invalid_token" | "insufficient_scope" | "invalid_request",
    public scope?: string,
  ) {
    super(message);
  }
}

interface JwksEntry {
  getKey: JWTVerifyGetKey;
  createdAt: number;
}
const jwksCache = new Map<string, JwksEntry>();

/** Test hook: replace key resolution for an issuer (keyed by oktaIssuer). */
let keyResolverOverride: ((issuer: string) => JWTVerifyGetKey | undefined) | undefined;
export function __setKeyResolverOverride(fn: typeof keyResolverOverride) {
  keyResolverOverride = fn;
}
export function __clearJwksCache() {
  jwksCache.clear();
}

/** JWKS cache keyed by issuer so switching Okta orgs never collides. */
function getJwks(config: PitwallConfig): JWTVerifyGetKey {
  const override = keyResolverOverride?.(config.oktaIssuer);
  if (override) return override;
  const hit = jwksCache.get(config.oktaIssuer);
  if (hit && Date.now() - hit.createdAt < config.jwksCacheTtlMs) return hit.getKey;
  const getKey = createRemoteJWKSet(new URL(`${config.oktaIssuer}/v1/keys`), {
    cacheMaxAge: config.jwksCacheTtlMs,
  });
  jwksCache.set(config.oktaIssuer, { getKey, createdAt: Date.now() });
  return getKey;
}

export function parseScopes(scp: unknown): string[] {
  if (Array.isArray(scp)) return scp.filter((s): s is string => typeof s === "string");
  if (typeof scp === "string") return scp.split(/\s+/).filter(Boolean);
  return [];
}

export async function verifyBearer(token: string, config: PitwallConfig): Promise<AuthContext> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, getJwks(config), {
      issuer: config.oktaIssuer,
      audience: config.oktaAudience,
    }));
  } catch (err) {
    throw new AuthError(`Token verification failed: ${(err as Error).message}`, 401, "invalid_token");
  }
  if (!payload.sub) throw new AuthError("Token missing sub", 401, "invalid_token");
  if (payload.exp === undefined) throw new AuthError("Token missing exp", 401, "invalid_token");

  const cid = typeof payload.cid === "string" ? payload.cid : undefined;
  if (config.allowedClientIds.length && (!cid || !config.allowedClientIds.includes(cid))) {
    throw new AuthError("Client not allowed", 401, "invalid_token");
  }
  const act =
    payload.act && typeof payload.act === "object" ? (payload.act as XaaActClaim) : undefined;
  return { sub: payload.sub, cid, scopes: parseScopes(payload.scp), act, claims: payload };
}

/** Local-only mock identity driven by the `x-mock-scopes` header. */
export function mockAuth(header: string | undefined): AuthContext {
  const scopes = parseScopes(header ?? "");
  return {
    sub: "mock-user",
    cid: "mock-agent",
    scopes,
    act: { sub: "mock-agent" },
    claims: { sub: "mock-user", scp: scopes },
  };
}

export function requireScope(auth: AuthContext, scope: string) {
  if (!auth.scopes.includes(scope)) {
    throw new AuthError(`Missing required scope: ${scope}`, 403, "insufficient_scope", scope);
  }
}
