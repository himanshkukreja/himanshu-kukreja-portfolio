import "server-only";

/**
 * The Worker's KV namespace (PAGES binding, wrangler.jsonc) for small admin values shared by every isolate and colo:
 * the admin dashboards' cached results (sharedCache.ts) and derived content facts (lesson stage lists). One KV read is
 * a single subrequest answered from the colo's copy (writes reach other colos within ~60 s), where the Next data
 * cache (R2 + tag Durable Objects) cost a dozen lookups per admin request.
 *
 * Outside Cloudflare (next dev, scripts) there is no binding: callers fall back to their own path.
 */
type Kv = {
  get(key: string, type: "text"): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
};

export const adminKv = (): Kv | undefined =>
  (globalThis as unknown as Record<symbol, { env?: { PAGES?: Kv } } | undefined>)[Symbol.for("__cloudflare-context__")]?.env?.PAGES;

/** KV's own limit is 25 MiB a value; admin results are far smaller, anything near it isn't worth a write. */
const MAX_BYTES = 20 * 1024 * 1024;

export async function kvGetJson<T>(key: string): Promise<{ value: T; bytes: number } | null> {
  const kv = adminKv();
  if (!kv) return null;
  const text = await kv.get(key, "text");
  if (!text) return null;
  return { value: JSON.parse(text) as T, bytes: text.length };
}

/** Best effort: false when there is no KV or the write failed. */
export async function kvPutJson(key: string, value: unknown, ttlSec: number): Promise<boolean> {
  const kv = adminKv();
  if (!kv) return false;
  const text = JSON.stringify(value);
  if (text.length > MAX_BYTES) return false;
  try {
    await kv.put(key, text, { expirationTtl: Math.max(60, Math.round(ttlSec)) });
    return true;
  } catch {
    return false;
  }
}
