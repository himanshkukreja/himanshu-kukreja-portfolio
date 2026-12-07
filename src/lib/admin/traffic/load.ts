/**
 * Row loading for the traffic report (service role, read-only).
 * Reads a window of analytics_events from the shared copy (eventStore.ts, capped at the 200k most
 * recent rows per window) and caches the normalised dataset for 60 s so every card of one page load
 * shares a single scan.
 */
import { dropInternal } from "@/lib/analytics/excludeServer";
import { supabase } from "@/lib/supabase";
import { eventSnapshot, eventsHeld, EVENT_COLUMNS, rowAt, str, windowIndexes, type StoredEvent } from "@/lib/admin/eventStore";
import { normalise, type Ev, type RawRow } from "./model";
import { prepare, type Dataset } from "./report";

export const CAP = 200_000;
const TTL = 60_000;
const PAGE = 1000;
/** windows up to this long (live: the last 24 h) are read straight from Supabase when this isolate doesn't hold the copy */
const SHORT_MS = 26 * 3_600_000;

/** analytics_events rows in [fromIso, toIso), oldest first: from the shared copy, or a direct read for a short window */
async function windowRows(from: number, to: number): Promise<StoredEvent[]> {
  const fromIso = new Date(from).toISOString();
  const toIso = new Date(to).toISOString();
  if (eventsHeld() || to - from > SHORT_MS) {
    const snap = await eventSnapshot();
    return windowIndexes(snap, fromIso, toIso).map((i) => rowAt(snap, i));
  }
  const out: StoredEvent[] = [];
  for (let o = 0; ; o += PAGE) {
    const { data, error } = await supabase
      .from("analytics_events")
      .select(EVENT_COLUMNS)
      .gte("created_at", fromIso)
      .lt("created_at", toIso)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(o, o + PAGE - 1);
    if (error) throw new Error(`analytics_events: ${error.message}`);
    out.push(...((data ?? []) as unknown as StoredEvent[]));
    if ((data?.length ?? 0) < PAGE) return out;
  }
}

export type Loaded = { rows: Ev[]; total: number; capped: boolean };

async function loadRaw(from: number, to: number): Promise<Loaded> {
  // the window's rows from the shared copy of the table (eventStore.ts) instead of paging through Supabase each time
  const all = await windowRows(from, to);
  const total = all.length;
  const skip = Math.max(0, total - CAP); // keep the most recent CAP rows
  // the owner's test accounts, their browsers and dev/localhost rows aren't traffic
  const rows: Ev[] = [];
  for (const r of await dropInternal(all.slice(skip) as unknown as (RawRow & { metadata?: Record<string, unknown> | null })[])) rows.push(normalise(r));
  return { rows, total, capped: skip > 0 };
}

// Workers: a request must never await a promise another request created (it fails once that request ends), so only
// settled values are shared across requests; concurrent misses each compute.
const cache = new Map<string, { at: number; v: unknown }>();
async function cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < ttl) return hit.v as T;
  if (cache.size > 40) for (const [k, v] of cache) if (now - v.at > ttl) cache.delete(k);
  const v = await fn();
  cache.set(key, { at: Date.now(), v });
  return v;
}

/**
 * Distinct visitor ids matching `filter`, without paging through every row of a heavy visitor:
 * each round excludes the ids already found.
 */
async function distinctVisitors(apply: (q: ReturnType<typeof base>) => ReturnType<typeof base>, ids?: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  const run = async (subset?: string[]) => {
    for (let round = 0; round < 50; round++) {
      let q = apply(base());
      if (subset) {
        const remaining = subset.filter((v) => !found.has(v));
        if (!remaining.length) return;
        q = q.in("visitor_id", remaining);
      } else if (found.size) {
        q = q.not("visitor_id", "in", `(${[...found].map((v) => `"${v.replace(/"/g, "")}"`).join(",")})`);
      }
      const { data, error } = await q.limit(PAGE);
      if (error) throw new Error(error.message);
      const before = found.size;
      for (const r of (data ?? []) as { visitor_id: string }[]) found.add(r.visitor_id);
      if ((data?.length ?? 0) < PAGE || found.size === before) return;
    }
  };
  if (ids) {
    const chunks: string[][] = [];
    for (let i = 0; i < ids.length; i += 120) chunks.push(ids.slice(i, i + 120));
    for (let i = 0; i < chunks.length; i += 4) await Promise.all(chunks.slice(i, i + 4).map((c) => run(c)));
  } else await run();
  return found;
}
const base = () => supabase.from("analytics_events").select("visitor_id");

/**
 * Visitor ids that ever carried this (admin) user id — "exclude my visits". From the shared copy of the table
 * (eventStore.ts) when this isolate holds it (paging Supabase cost a round trip per 1000 rows), else from Supabase.
 */
export function meVisitors(userId: string): Promise<Set<string>> {
  return cached(`me:${userId}`, 5 * 60_000, async () => {
    if (!eventsHeld()) return distinctVisitors((q) => q.eq("user_id", userId));
    const found = new Set<string>();
    const snap = await eventSnapshot();
    for (let i = 0; i < snap.n; i++) if (str(snap, "user_id", i) === userId) found.add(str(snap, "visitor_id", i) as string);
    return found;
  });
}

/** when the retention migration isn't applied yet (no first-seen table / RPC): skip the lookup for a while */
let firstSeenMissingAt = 0;
const MISSING = /PGRST202|PGRST205|42883|42P01|does not exist|could not find/i;

/**
 * Which of `ids` were first seen in rows the retention job archived (analytics_visitor_first_seen, see
 * lib/analytics/retention.ts) before `before`. One RPC per 1000 ids (PostgREST returns at most 1000 rows).
 */
async function archivedPrior(ids: string[], before: number): Promise<Set<string>> {
  const out = new Set<string>();
  if (!ids.length || Date.now() - firstSeenMissingAt < 10 * 60_000) return out;
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 1000) chunks.push(ids.slice(i, i + 1000));
  const iso = new Date(before).toISOString();
  for (let i = 0; i < chunks.length; i += 4) {
    const results = await Promise.all(chunks.slice(i, i + 4).map((c) => supabase.rpc("analytics_prior_visitors", { ids: c, before: iso })));
    for (const { data, error } of results) {
      if (error) {
        if (MISSING.test(`${error.code ?? ""} ${error.message}`)) {
          firstSeenMissingAt = Date.now();
          return out;
        }
        throw new Error(`analytics_prior_visitors: ${error.message}`);
      }
      // a set of text comes back as plain values (or one-key objects on older PostgREST)
      for (const v of (data ?? []) as unknown[]) {
        const id = typeof v === "string" ? v : v && typeof v === "object" ? Object.values(v)[0] : null;
        if (typeof id === "string") out.add(id);
      }
    }
  }
  return out;
}

/**
 * Which of `ids` were seen before `before` (→ returning, not new). From the shared copy when held (every row older than
 * the window is in it; the Supabase version asks in chunks of 120 ids, 4 at a time: tens of round trips for a month),
 * else from Supabase (a short window has few ids). Browsers whose old rows the retention job archived are asked of
 * their first-seen table, so the answer is the same as before the delete.
 */
export async function priorVisitors(ids: string[], before: number): Promise<Set<string>> {
  if (!ids.length) return new Set();
  let found: Set<string>;
  if (!eventsHeld()) found = await distinctVisitors((q) => q.lt("created_at", new Date(before).toISOString()), ids);
  else {
    const want = new Set(ids);
    found = new Set<string>();
    // oldest first: stop at the window start
    const snap = await eventSnapshot();
    for (let i = 0; i < snap.n; i++) {
      if (snap.t[i] >= before) break;
      const v = str(snap, "visitor_id", i);
      if (v && want.has(v)) found.add(v);
    }
  }
  for (const v of await archivedPrior(ids.filter((v) => !found.has(v)), before)) found.add(v);
  return found;
}

export type DatasetInfo = Dataset & { total: number; capped: boolean; from: number; to: number };

/**
 * Clean dataset for [from, to). `to` is rounded up to the minute so successive requests share
 * the cache. `meUser` (admin id) → that admin's rows and devices are excluded. `prior: false` → `prior` is left empty
 * (the live card reads it only to tell new from returning visitors, i.e. with a visitor filter).
 */
export function getDataset(from: number, to: number, meUser: string | null, ttl = TTL, opts: { prior?: boolean } = {}): Promise<DatasetInfo> {
  const step = ttl < TTL ? 10_000 : 60_000;
  const toR = Math.ceil(to / step) * step;
  const withPrior = opts.prior !== false;
  return cached(`ds:${from}:${toR}:${meUser ?? "-"}${withPrior ? "" : ":np"}`, ttl, async () => {
    const [loaded, me] = await Promise.all([
      cached(`raw:${from}:${toR}`, ttl, () => loadRaw(from, toR)),
      meUser ? meVisitors(meUser) : Promise.resolve(new Set<string>()),
    ]);
    const pre = prepare(loaded.rows, { meVisitors: me, meUser });
    const prior = withPrior ? await priorVisitors([...pre.firstSeen.keys()], from) : new Set<string>();
    return { ...pre, prior, total: loaded.total, capped: loaded.capped, from, to: toR };
  });
}
