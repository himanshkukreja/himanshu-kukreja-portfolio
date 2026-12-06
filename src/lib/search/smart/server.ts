import "server-only";
/**
 * The smart-search engine on the server: built once per instance from the two cached index routes
 * (/api/search/index for documents, /api/search/transcripts for lecture moments and shorts, both ISR and
 * served from the CDN), kept 15 minutes, then rebuilt in the background while the old one keeps answering.
 * One per server process (on globalThis), shared by every route that searches.
 * If the routes can't be fetched (a protected preview deployment), the same builders run in-process.
 *
 * Also the shared request gate: while SMART_SEARCH_PUBLIC is false only admins get through.
 */
import { controlMap, isLive } from "@/lib/learn/controls";
import type { TranscriptIndex } from "@/lib/learn/lecture/transcript";
import { getAdmin } from "@/lib/admin/auth";
import { SmartEngine, transcriptDocs } from "./engine";
import { SMART_SEARCH_PUBLIC } from "./flag";
import { rowToDoc, type DocIndex } from "./types";
import { buildDocIndex, INDEX_PARTS, type IndexPart } from "./build";
import { background, isProductionDeploy, selfFetch } from "@/lib/platform";
import { LocalSearch, RemoteSearch, type SearchApi } from "./api";

const TTL = 15 * 60_000;
// Workers: a request must never await a promise another request created (it fails once that request ends): the settled
// engine only; concurrent cold misses each load.
type EngineState = { at: number; engine: SmartEngine; refreshing: boolean } | null;
// on globalThis, not in this module: every route bundled into the same server process (/api/search/smart and the
// course chat, in `next dev` or `next start`) shares one engine instead of each building its own at the same time
const g = globalThis as typeof globalThis & { __sdSmartEngine?: EngineState };

async function fetchJson<T>(url: string): Promise<T | null> {
  try {
    // this site's own routes: on Cloudflare through the Worker's self-reference (it can't fetch its own domain)
    const r = await selfFetch(url, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

async function load(origin: string): Promise<SmartEngine> {
  const part = (p: IndexPart) => fetchJson<DocIndex>(`${origin}/api/search/index/${p}`).then((d) => (d && Array.isArray(d.d) ? d : buildDocIndex(p)));
  const [parts, moments] = await Promise.all([
    Promise.all(INDEX_PARTS.map(part)),
    fetchJson<TranscriptIndex>(`${origin}/api/search/transcripts`).then(async (t) => {
      if (t && Array.isArray(t.m)) return t;
      const { GET } = await import("@/app/api/search/transcripts/route");
      return (await (await GET()).json()) as TranscriptIndex;
    }),
  ]);
  const docs = parts.flatMap((p) => p.d.map(rowToDoc));
  const built = parts.map((p) => p.built).sort().pop() ?? "";
  return new SmartEngine([...docs, ...transcriptDocs(moments)], `${built}|${moments.built}`, parts.flatMap((p) => p.syn ?? []));
}

export async function getEngine(origin: string): Promise<SmartEngine> {
  const state = g.__sdSmartEngine ?? null;
  if (state && Date.now() - state.at < TTL) return state.engine;
  if (state && !state.refreshing) {
    // stale: answer from the old engine, swap in the new one when it's ready
    const old = state;
    old.refreshing = true;
    background(
      load(origin)
        .then((e) => void (g.__sdSmartEngine = { at: Date.now(), engine: e, refreshing: false }))
        .catch(() => void (old.refreshing = false)),
    );
    return old.engine;
  }
  if (state) return state.engine;
  const engine = await load(origin);
  g.__sdSmartEngine = { at: Date.now(), engine, refreshing: false };
  return engine;
}

/**
 * The engine for this request's queries: on Cloudflare the search Worker (the SEARCH binding: the engine doesn't fit in
 * the site's Worker), elsewhere the engine in this process.
 */
export function getSearch(origin: string): SearchApi {
  const ctx = (globalThis as unknown as Record<symbol, { env?: { SEARCH?: ConstructorParameters<typeof RemoteSearch>[0] } } | undefined>)[Symbol.for("__cloudflare-context__")];
  const svc = ctx?.env?.SEARCH;
  if (svc) return new RemoteSearch(svc);
  // next dev only: SDM_SEARCH_URL=<a deployed search Worker's workers.dev URL> tries the remote engine locally
  const url = process.env.NODE_ENV === "development" ? process.env.SDM_SEARCH_URL : undefined;
  if (url) return new RemoteSearch({ fetch: (u, init) => fetch(u.replace("https://search.internal", url.replace(/\/$/, "")), init) });
  return new LocalSearch(getEngine(origin));
}

/**
 * The publishing-control check every query runs (hidden or not-yet-due content never comes back). The function also
 * carries `blocked`, the gates that aren't live now, for the search Worker (a function can't be sent there).
 */
export async function liveCheck(): Promise<((gate: string) => boolean) & { blocked: string[] }> {
  const controls = await controlMap();
  const now = Date.now();
  const live = (gate: string) => isLive(controls.get(gate), now);
  return Object.assign(live, { blocked: [...controls.keys()].filter((g) => !live(g)) });
}

/**
 * Local development only: `/chat?preview=1` sends this header so the page can be tried and
 * screenshotted without signing in (like /admin?preview=1). Never honoured outside `next dev`.
 */
export const devPreview = (request: Request) => process.env.NODE_ENV === "development" && request.headers.get("x-smart-preview") === "1";

/** Admin check per access token, remembered 5 minutes (the preview gate runs on every keystroke-settled query). */
const admins = new Map<string, { at: number; ok: boolean }>();
export async function previewAllowed(request: Request): Promise<boolean> {
  if (SMART_SEARCH_PUBLIC || devPreview(request)) return true;
  const token = (request.headers.get("authorization") || "").slice(7).trim();
  if (!token) return false;
  const hit = admins.get(token);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.ok;
  const ok = !!(await getAdmin(request).catch(() => null));
  if (admins.size > 200) admins.clear();
  admins.set(token, { at: Date.now(), ok });
  return ok;
}

/** Where to fetch the cached index routes: production's own site URL, else this deployment's origin. */
export const originOf = (request: Request) =>
  (isProductionDeploy() && process.env.NEXT_PUBLIC_SITE_URL ? process.env.NEXT_PUBLIC_SITE_URL : new URL(request.url).origin).replace(/\/$/, "");
