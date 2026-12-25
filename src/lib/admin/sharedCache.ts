import "server-only";
import { unstable_cache, revalidateTag } from "next/cache";
import { after } from "next/server";
import { background } from "@/lib/platform";
import { adminKv, kvGetJson, kvPutJson } from "./kv";

/**
 * Cross-instance stale-while-revalidate cache for the admin dashboards' read endpoints (PostHog HogQL / REST and the
 * Supabase aggregations behind Traffic, Journeys, Live, Learners, …).
 *
 * Why: requests spread over many short-lived instances (Cloudflare isolates), so per-instance memory caches almost
 * never hit and each poll paid for a cold PostHog/Supabase round trip (PostHog's query API alone answers in 0.5–20 s).
 *
 * - younger than `revalidate` s: served as is;
 * - older: served at once, and refreshed AFTER the response is sent;
 * - older than `maxAge` s (nobody looked for a long while): a fresh value is computed and waited for, but at most
 *   `staleWaitMs` (default 1.5 s) when an older copy exists: past that the old copy is shown and the fresh one lands in
 *   the store for the next look, so a dashboard opened after a quiet day neither shows yesterday's numbers when today's
 *   are quick to get nor makes the owner wait out a 10–30 s rebuild;
 * - missing: computed and stored.
 *
 * Where values live:
 * - On Cloudflare: Workers KV (adminKv(), one read per request, answered from the colo's copy) behind a per-isolate
 *   memory layer of settled values (kept as JSON text, parsed per request, so callers may mutate what they get).
 *   Refreshes run in the request's waitUntil. Tags are epochs: invalidateShared(tag) stamps the tag's time in KV and
 *   any value stored before it counts as missing (a learner reset shows at once).
 * - Elsewhere in Next (next dev, Vercel): the Next data cache (`unstable_cache`, below). The Next data cache on
 *   Cloudflare is R2 + tag Durable Objects, and its generation scheme read up to 13 entries per request: a dozen R2/DO
 *   round trips and their CPU for every admin card, which is why KV wins there.
 * - Outside a Next request (tsx timing scripts): the same rules on an in-memory map.
 *
 * Next data cache notes: in Next 15.3 a route handler's response doesn't END until a stale entry's background
 * revalidation finishes, and `revalidateTag()` inside `after()` is applied only once every after-callback is done,
 * so instead of unstable_cache's own `revalidate`, a refresh writes a NEW generation entry: g = floor(time /
 * revalidate) of the args. A read looks up the latest generations in parallel (back to maxAge, at most 12; their
 * lookup function throws instead of computing, so an absent generation costs one cache read and stores nothing), then
 * the base entry (computed on a miss: the cold path). Staleness is decided from the time stamped next to each value.
 *
 * Arguments become part of the key (JSON), so pass only plain, bounded values (window ids, filters, ids), never `now`.
 * Values must be JSON-serialisable (no Maps, no functions) and stay under 2 MB.
 * Tags: `admin-data` and `admin:<name>`; invalidateShared(tag) drops every stored copy under a tag.
 *
 * Workers rule: a request never awaits a promise another request created (it fails once that request ends), so only
 * settled values are shared; identical concurrent misses each compute.
 */

export const ADMIN_DATA_TAG = "admin-data";

type Opts<A extends unknown[], T> = {
  /** seconds a value counts as fresh (may depend on the arguments, e.g. a 24 h window vs a 90 d one) */
  revalidate: number | ((...args: A) => number);
  /** seconds after which a value is not served and the call waits for a fresh one (default 10× revalidate, 10 min–2 h) */
  maxAge?: number | ((...args: A) => number);
  tags?: string[];
  /**
   * false → answer with this value but don't store it (e.g. a report with failed sections): the stored good value
   * keeps being served and the next request tries again.
   */
  keep?: (v: T) => boolean;
  /** past maxAge with an older copy at hand: how long to wait for the fresh value before showing the older one */
  staleWaitMs?: number;
  /**
   * A view the admin opens first (a page's default range, no search or filter): calls with these arguments are noted
   * in KV (warm registry) and the warm-up cron (lib/admin/warm.ts) keeps their entries from expiring.
   */
  warm?: (...args: A) => boolean;
};

/** thrown inside the cached function to hand a value back without storing it */
class Unkept<T> extends Error {
  constructor(readonly value: T) {
    super("admin shared cache: value not kept");
  }
}
/** a generation that hasn't been written: thrown so unstable_cache stores nothing */
class Absent extends Error {}

type Stamped<T> = { at: number; v: T };

const inNext = () => !!process.env.NEXT_RUNTIME;
/** keeps the function alive briefly after a refresh so the data-cache write (not awaited by unstable_cache) lands */
const WRITE_GRACE_MS = 400;
/** most generations one read looks up (parallel data-cache reads); older copies fall back to the base entry */
const GEN_LOOKBACK = 12;

/* in-memory stand-in (scripts / tests) with the same fresh → stale → background refresh behaviour */
const mem = new Map<string, Stamped<unknown> & { refreshing?: boolean; tags?: string[] }>();

async function memSwr<T>(key: string, revalidateS: number, fn: () => Promise<T>, tags: string[] = []): Promise<Stamped<T>> {
  const hit = mem.get(key);
  if (hit) {
    if (Date.now() - hit.at > revalidateS * 1000 && !hit.refreshing) {
      hit.refreshing = true;
      fn().then(
        (v) => {
          mem.set(key, { at: Date.now(), v, tags });
        },
        () => {
          hit.refreshing = false;
        }
      );
    }
    return { at: hit.at, v: hit.v as T };
  }
  const v = await fn();
  const at = Date.now();
  mem.set(key, { at, v, tags });
  if (mem.size > 500) for (const k of [...mem.keys()].slice(0, 100)) mem.delete(k);
  return { at, v };
}

/* ───────────────────────────── Workers KV store ───────────────────────────── */

const KV_PREFIX = "admin-swr:v1:";
const EPOCH_KEY = `${KV_PREFIX}~epochs`;
/** a stored value outlives maxAge by far: an old copy shown at once (and refreshed) beats a cold rebuild */
const KV_TTL_S = 7 * 86_400;
/** after a cold compute fails, the same isolate answers with an error for this long instead of retrying the source */
const COLD_FAIL_BACKOFF_MS = 60_000;
const STALE_WAIT_MS = 1500;
/** how long an isolate trusts its copy of the tag epochs before reading them again */
const EPOCH_TTL_MS = 5000;
const MEM_MAX = 120;

/** settled values only, as JSON text (parsed per request) with their time and tags */
const kvMem = new Map<string, { at: number; text: string; tags: string[] }>();
/** tag → time it was invalidated: read from KV (every EPOCH_TTL_MS) merged with this isolate's own invalidations */
let epochs: { read: number; map: Record<string, number> } | null = null;
const localEpochs: Record<string, number> = {};

function memPut(key: string, at: number, text: string, tags: string[]) {
  kvMem.delete(key);
  kvMem.set(key, { at, text, tags });
  if (kvMem.size > MEM_MAX) kvMem.delete(kvMem.keys().next().value as string);
}

const epochOf = (map: Record<string, number>, tags: string[]) => tags.reduce((a, t) => Math.max(a, map[t] ?? 0, localEpochs[t] ?? 0), 0);

async function readEpochs(): Promise<Record<string, number>> {
  if (epochs && Date.now() - epochs.read < EPOCH_TTL_MS) return epochs.map;
  const r = await kvGetJson<Record<string, number>>(EPOCH_KEY).catch(() => null);
  epochs = { read: Date.now(), map: r?.value && typeof r.value === "object" ? r.value : {} };
  return epochs.map;
}

async function kvKey(name: string, args: unknown[]): Promise<string> {
  const json = JSON.stringify(args);
  if (json.length <= 300) return `${KV_PREFIX}${name}:${json}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
  return `${KV_PREFIX}${name}:#${Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Drop every stored copy under `tag` (`admin-data`, `admin:<name>`, or a tag passed in opts.tags), everywhere: KV
 * epochs on Cloudflare, revalidateTag for the Next data cache, the in-memory map in scripts.
 */
export async function invalidateShared(tag: string): Promise<void> {
  const now = Date.now();
  localEpochs[tag] = now;
  for (const [k, e] of kvMem) if (e.tags.includes(tag)) kvMem.delete(k);
  for (const [k, e] of mem) if (e.tags?.includes(tag)) mem.delete(k);
  try {
    revalidateTag(tag);
  } catch {
    // not inside a request (scripts): nothing to revalidate
  }
  if (!adminKv()) return;
  const cur = (await kvGetJson<Record<string, number>>(EPOCH_KEY).catch(() => null))?.value ?? {};
  const map = { ...cur, [tag]: now };
  epochs = { read: now, map };
  await kvPutJson(EPOCH_KEY, map, 30 * 86_400);
}

/* ───────────────────────────── warm registry ───────────────────────────── */

/**
 * The cron warm-up's list: which entries (name + arguments) the admin opened lately, and when the admin last opened
 * any. Noted by the wrapper below (sharedCache opts.warm), merged into one KV value at most every WARM_NOTE_MS per
 * isolate (or at once for an entry this isolate hasn't noted). Entries unused for WARM_FORGET_MS drop out.
 */
export const WARM_KEY = `${KV_PREFIX}~warm`;
const WARM_NOTE_MS = 10 * 60_000;
const WARM_FORGET_MS = 3 * 86_400_000;
export type WarmEntry = { name: string; args: unknown[]; last: number };
export type WarmRegistry = { at: number; entries: Record<string, WarmEntry> };
const noted = new Map<string, WarmEntry>();
let notedFlush = 0;

function noteUse(name: string, args: unknown[]) {
  const id = `${name}:${JSON.stringify(args)}`;
  const now = Date.now();
  const isNew = !noted.has(id);
  noted.set(id, { name, args, last: now });
  if (!isNew && now - notedFlush < WARM_NOTE_MS) return;
  notedFlush = now;
  const mine = Object.fromEntries(noted);
  background(
    kvGetJson<WarmRegistry>(WARM_KEY)
      .catch(() => null)
      .then((cur) => {
        const entries: Record<string, WarmEntry> = {};
        for (const [k, e] of Object.entries({ ...(cur?.value?.entries ?? {}) })) if (now - e.last < WARM_FORGET_MS) entries[k] = e;
        for (const [k, e] of Object.entries(mine)) if (!entries[k] || entries[k].last < e.last) entries[k] = e;
        return kvPutJson(WARM_KEY, { at: Math.max(now, cur?.value?.at ?? 0), entries } satisfies WarmRegistry, 7 * 86_400);
      })
  );
}

/** Warm-up of one entry: "fresh" (left alone), "refreshed", "unkept" (computed, not stored), "no-kv". */
export type WarmResult = "fresh" | "refreshed" | "unkept" | "no-kv";
/** "active": the admin used the dashboards within the last couple of hours; "idle": within the last day */
export type WarmMode = "active" | "idle";
const warmers = new Map<string, (mode: WarmMode, args: unknown[]) => Promise<WarmResult>>();
/** the warm-up of every warmable cache defined in the modules loaded so far, by name */
export const warmerFor = (name: string) => warmers.get(name);

/**
 * When an entry counts as near expiry for the cron (every 10 minutes): while the admin is active, 20 min before
 * maxAge (so a page opened between two runs is served from a copy younger than maxAge, at once); while idle (a day at
 * most), every 6 h, so entries never go missing and a first open after a quiet spell waits at most staleWaitMs.
 */
export function warmAfterS(mode: WarmMode, revalidateS: number, maxAgeS: number): number {
  const active = Math.max(revalidateS, maxAgeS - 1200, 540);
  return mode === "active" ? active : Math.max(active, 6 * 3600 - 300);
}

export function sharedCache<A extends unknown[], T>(name: string, fn: (...args: A) => Promise<T>, opts: Opts<A, T>): (...args: A) => Promise<T> {
  const revalidateOf = (args: A) => Math.max(1, Math.round(typeof opts.revalidate === "function" ? opts.revalidate(...args) : opts.revalidate));
  const maxAgeOf = (args: A, rv: number) => (opts.maxAge == null ? Math.min(7200, Math.max(600, rv * 10)) : typeof opts.maxAge === "function" ? opts.maxAge(...args) : opts.maxAge);
  // stamped with the time the work STARTED: a value whose reads began before an invalidation never outranks it
  const stamped = async (...args: A): Promise<Stamped<T>> => {
    const at = Date.now();
    const v = await fn(...args);
    if (opts.keep && !opts.keep(v)) throw new Unkept(v);
    return { at, v };
  };
  const tags = [ADMIN_DATA_TAG, `admin:${name}`, ...(opts.tags ?? [])];

  /** base entry: computed on a miss (first use, or after its tags were revalidated) */
  const base = unstable_cache(stamped, ["admin-shared-v3", name], { revalidate: false, tags });

  /** generation entries: written only from `pending` (a value this instance just computed), never computed on a read */
  const pending = new Map<string, Stamped<T>>();
  const genKey = (rv: number, gen: number, args: A) => `${rv}|${gen}|${JSON.stringify(args)}`;
  const genFns = new Map<number, (rv: number, gen: number, ...args: A) => Promise<Stamped<T>>>();
  const genFn = (rv: number) => {
    let f = genFns.get(rv);
    if (!f) {
      f = unstable_cache(
        async (r: number, gen: number, ...args: A) => {
          const v = pending.get(genKey(r, gen, args));
          if (!v) throw new Absent("absent");
          return v;
        },
        ["admin-shared-gen-v3", name],
        // read for at most GEN_LOOKBACK periods; expiring after that keeps the store small
        { revalidate: Math.max((GEN_LOOKBACK + 2) * rv, 600), tags }
      );
      genFns.set(rv, f);
    }
    return f;
  };
  const readGen = (rv: number, gen: number, args: A) =>
    genFn(rv)(rv, gen, ...args).then(
      (v) => v,
      (e) => {
        if (e instanceof Absent) return null;
        throw e;
      }
    );
  /** store `v` as its period's generation (a miss on that entry hands `v` to unstable_cache) */
  const writeGen = async (rv: number, args: A, v: Stamped<T>) => {
    const gen = Math.floor(v.at / (rv * 1000));
    const k = genKey(rv, gen, args);
    pending.set(k, v);
    try {
      await genFn(rv)(rv, gen, ...args);
    } finally {
      pending.delete(k);
    }
  };

  /**
   * Newest stored copy: the latest generations (up to maxAge back, at most GEN_LOOKBACK periods, looked up in
   * parallel), else the base entry.
   */
  const read = async (rv: number, maxAgeS: number, args: A): Promise<Stamped<T>> => {
    const g = Math.floor(Date.now() / (rv * 1000));
    const n = Math.min(GEN_LOOKBACK, Math.max(2, Math.ceil(maxAgeS / rv) + 1));
    const found = await Promise.all(Array.from({ length: n }, (_, i) => readGen(rv, g - i, args)));
    const best = found.filter((x): x is Stamped<T> => !!x && typeof x.at === "number").sort((a, b) => b.at - a.at)[0];
    return best ?? base(...args);
  };

  // one background refresh per entry per period per instance. Identical concurrent calls are NOT merged into one promise:
  // on Workers a request can't await a promise another request created (it fails once that request ends).
  const refreshedAt = new Map<string, number>();

  const refreshLater = (key: string, args: A, rv: number) => {
    if (Date.now() - (refreshedAt.get(key) ?? 0) < rv * 1000) return;
    try {
      after(async () => {
        try {
          await writeGen(rv, args, await stamped(...args));
          await new Promise((r) => setTimeout(r, WRITE_GRACE_MS));
        } catch {
          // failed or not kept: the stored value stays; the next try waits a period (a failing source, e.g. a
          // Supabase project over quota, must not be hit again on every request)
          refreshedAt.set(key, Date.now());
        }
      });
      refreshedAt.set(key, Date.now());
      if (refreshedAt.size > 2000) refreshedAt.clear();
    } catch {
      // not inside a request (no after() here): nothing to schedule
    }
  };

  /* ── Cloudflare: Workers KV + per-isolate memory ── */

  const staleWait = opts.staleWaitMs ?? STALE_WAIT_MS;
  /** compute, keep in memory and write to KV (the write is awaited only by background refreshes) */
  const computeKv = async (key: string, args: A, awaitWrite: boolean): Promise<Stamped<T> | Unkept<T>> => {
    const fresh = await stamped(...args).catch((e) => {
      if (e instanceof Unkept) return e as Unkept<T>;
      throw e;
    });
    if (fresh instanceof Unkept) return fresh;
    const text = JSON.stringify(fresh);
    memPut(key, fresh.at, text, tags);
    const put = kvPutJson(key, fresh, KV_TTL_S);
    if (awaitWrite) await put;
    else background(put);
    return fresh;
  };
  /** per isolate: when a cold compute (nothing stored) last failed, so a failing source isn't asked on every request */
  const coldFailedAt = new Map<string, number>();
  const refreshKv = (key: string, args: A, rv: number) => {
    if (Date.now() - (refreshedAt.get(key) ?? 0) < rv * 1000) return null;
    refreshedAt.set(key, Date.now());
    if (refreshedAt.size > 2000) refreshedAt.clear();
    const p = computeKv(key, args, true).catch(() => {
      // failed: the stored value stays; the next try waits a period (don't hammer a failing source)
      refreshedAt.set(key, Date.now());
      return null;
    });
    background(p);
    return p;
  };
  const viaKv = async (args: A): Promise<T> => {
    const rv = revalidateOf(args);
    const key = await kvKey(name, args);
    let hit: Stamped<T> | null = null;
    const m = kvMem.get(key);
    if (m && m.at > epochOf({}, tags)) hit = { at: m.at, v: (JSON.parse(m.text) as Stamped<T>).v };
    if (!hit || Date.now() - hit.at > rv * 1000) {
      // another isolate may hold a newer copy
      const [stored, ep] = await Promise.all([kvGetJson<Stamped<T>>(key).catch(() => null), readEpochs()]);
      const floor = epochOf(ep, tags);
      if (hit && hit.at <= floor) hit = null;
      const s = stored?.value;
      if (s && typeof s.at === "number" && s.at > floor && (!hit || s.at > hit.at)) {
        hit = s;
        memPut(key, s.at, JSON.stringify(s), tags);
      }
    }
    if (!hit) {
      // nothing stored and the last cold compute here failed moments ago: fail fast instead of asking the source again
      const failed = coldFailedAt.get(key);
      if (failed && Date.now() - failed < COLD_FAIL_BACKOFF_MS) throw new Error(`${name}: source unavailable (retrying shortly)`);
      const fresh = await computeKv(key, args, false).catch((e) => {
        coldFailedAt.set(key, Date.now());
        if (coldFailedAt.size > 2000) coldFailedAt.clear();
        throw e;
      });
      coldFailedAt.delete(key);
      return fresh instanceof Unkept ? fresh.value : fresh.v;
    }
    const age = (Date.now() - hit.at) / 1000;
    if (age <= rv) return hit.v;
    const p = refreshKv(key, args, rv);
    if (age <= maxAgeOf(args, rv) || !p) return hit.v;
    // too old to show as current: wait a little for the fresh value, else show this one (the refresh carries on)
    const fresh = await Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), staleWait))]);
    if (fresh instanceof Unkept) return fresh.value;
    return fresh ? fresh.v : hit.v;
  };

  if (opts.warm)
    warmers.set(name, async (mode, raw) => {
      const args = raw as A;
      if (!adminKv()) return "no-kv";
      const rv = revalidateOf(args);
      const key = await kvKey(name, args);
      const [stored, ep] = await Promise.all([kvGetJson<Stamped<T>>(key).catch(() => null), readEpochs()]);
      const s = stored?.value;
      const age = s && typeof s.at === "number" && s.at > epochOf(ep, tags) ? (Date.now() - s.at) / 1000 : Infinity;
      if (age < warmAfterS(mode, rv, maxAgeOf(args, rv))) return "fresh";
      refreshedAt.set(key, Date.now());
      const r = await computeKv(key, args, true);
      return r instanceof Unkept ? "unkept" : "refreshed";
    });

  return (...args: A): Promise<T> => {
    if (opts.warm && adminKv()) {
      try {
        if (opts.warm(...args)) noteUse(name, args);
      } catch {
        // a bad predicate never fails the read
      }
    }
    if (adminKv()) return viaKv(args);
    const key = JSON.stringify(args);
    return (async () => {
      const rv = revalidateOf(args);
      let hit: Stamped<T>;
      try {
        hit = inNext() ? await read(rv, maxAgeOf(args, rv), args) : await memSwr(`${name}:${key}`, rv, async () => (await stamped(...args)).v, tags);
      } catch (e) {
        if (e instanceof Unkept) return e.value as T;
        // the data cache itself failing (not the work function) must not take the dashboard down
        if (e instanceof Error && /incrementalCache|unstable_cache/i.test(e.message)) return fn(...args);
        throw e;
      }
      if (!hit || typeof hit.at !== "number") return fn(...args);
      const age = (Date.now() - hit.at) / 1000;
      if (age <= rv) return hit.v;
      if (age <= maxAgeOf(args, rv)) {
        if (inNext()) refreshLater(key, args, rv);
        return hit.v;
      }
      // too old to show as current: compute now (waiting at most staleWaitMs) and store it as this period's copy
      const work = stamped(...args).then(
        async (fresh) => {
          if (inNext()) await writeGen(rv, args, fresh).catch(() => {});
          return fresh;
        },
        (e) => {
          if (e instanceof Unkept) return e as Unkept<T>;
          throw e;
        }
      );
      const fresh = await Promise.race([work, new Promise<null>((r) => setTimeout(() => r(null), staleWait))]);
      if (fresh instanceof Unkept) return fresh.value;
      if (fresh) return fresh.v;
      try {
        after(() => work.catch(() => {}));
      } catch {
        work.catch(() => {});
      }
      return hit.v;
    })();
  };
}
