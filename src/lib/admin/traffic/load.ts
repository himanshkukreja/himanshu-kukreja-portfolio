/**
 * Row loading for the traffic report (service role, read-only).
 * Reads a window of analytics_events from the shared copy (eventStore.ts, capped at the 200k most
 * recent rows per window) and caches the normalised dataset for 60 s so every card of one page load
 * shares a single scan.
 */
import { dropInternal } from "@/lib/analytics/excludeServer";
import { allEvents } from "@/lib/admin/eventStore";
import { normalise, type Ev, type RawRow } from "./model";
import { prepare, type Dataset } from "./report";

export const CAP = 200_000;
const TTL = 60_000;

export type Loaded = { rows: Ev[]; total: number; capped: boolean };

async function loadRaw(from: number, to: number): Promise<Loaded> {
  // the window's rows from the shared copy of the table (eventStore.ts) instead of paging through Supabase each time
  const fromIso = new Date(from).toISOString();
  const toIso = new Date(to).toISOString();
  const all = (await allEvents()).filter((r) => r.created_at >= fromIso && r.created_at < toIso);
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
 * Visitor ids that ever carried this (admin) user id — "exclude my visits". From the shared copy of the table
 * (eventStore.ts), which the report has loaded anyway: paging Supabase for it cost a round trip per 1000 rows.
 */
export function meVisitors(userId: string): Promise<Set<string>> {
  return cached(`me:${userId}`, 5 * 60_000, async () => {
    const found = new Set<string>();
    for (const r of await allEvents()) if (r.user_id === userId) found.add(r.visitor_id as string);
    return found;
  });
}

/**
 * Which of `ids` were seen before `before` (→ returning, not new). From the shared copy too: every row older than the
 * window is in it, and the Supabase version asked in chunks of 120 ids, 4 at a time (tens of round trips for a month).
 */
export async function priorVisitors(ids: string[], before: number): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const want = new Set(ids);
  const found = new Set<string>();
  // oldest first: stop at the window start
  for (const r of await allEvents()) {
    if (Date.parse(r.created_at) >= before) break;
    const v = r.visitor_id as string | null;
    if (v && want.has(v)) found.add(v);
  }
  return found;
}


export type DatasetInfo = Dataset & { total: number; capped: boolean; from: number; to: number };

/**
 * Clean dataset for [from, to). `to` is rounded up to the minute so successive requests share
 * the cache. `meUser` (admin id) → that admin's rows and devices are excluded.
 */
export function getDataset(from: number, to: number, meUser: string | null, ttl = TTL): Promise<DatasetInfo> {
  const step = ttl < TTL ? 10_000 : 60_000;
  const toR = Math.ceil(to / step) * step;
  return cached(`ds:${from}:${toR}:${meUser ?? "-"}`, ttl, async () => {
    const [loaded, me] = await Promise.all([
      cached(`raw:${from}:${toR}`, ttl, () => loadRaw(from, toR)),
      meUser ? meVisitors(meUser) : Promise.resolve(new Set<string>()),
    ]);
    const pre = prepare(loaded.rows, { meVisitors: me, meUser });
    const prior = await priorVisitors([...pre.firstSeen.keys()], from);
    return { ...pre, prior, total: loaded.total, capped: loaded.capped, from, to: toR };
  });
}
