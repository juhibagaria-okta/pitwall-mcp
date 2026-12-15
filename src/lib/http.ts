export class UpstreamError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
  }
}

export const OPENF1_BASE = "https://api.openf1.org/v1";
export const ERGAST_BASE = "https://api.jolpi.ca/ergast/f1";

type Params = Record<string, string | number | undefined>;

export async function getJson<T = unknown>(base: string, path: string, params: Params = {}): Promise<T> {
  const url = new URL(base + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v));
  let res: Response | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      res = await fetch(url, {
        headers: { accept: "application/json", "user-agent": "pitwall-mcp/1.0" },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      throw new UpstreamError(`Upstream request failed (${url.host}${path}): ${(e as Error).message}`);
    }
    if (res.status !== 429 || attempt === 2) break;
    await new Promise((r) => setTimeout(r, 600 * 2 ** attempt)); // back off on rate limits
  }
  if (!res) throw new UpstreamError(`No response from ${url.host}${path}`);
  if (res.status === 404) return [] as T; // OpenF1 returns 404 when there is no data
  if (!res.ok) throw new UpstreamError(`Upstream ${url.host}${path} returned HTTP ${res.status}`, res.status);
  try {
    return (await res.json()) as T;
  } catch {
    throw new UpstreamError(`Upstream ${url.host}${path} returned invalid JSON`, res.status);
  }
}

export const openf1 = <T = any[]>(path: string, params?: Params) => getJson<T>(OPENF1_BASE, path, params);
export const ergast = <T = any>(path: string, params?: Params) => getJson<T>(ERGAST_BASE, path, params);

export function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}
export function fail(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  return { isError: true, content: [{ type: "text" as const, text: `Error: ${msg}` }] };
}
