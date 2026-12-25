import "server-only";
import { supabase } from "@/lib/supabase";
import { background } from "@/lib/platform";

/**
 * One copy of analytics_events for the admin dashboards (Learners, Traffic and what's built on them), kept up to date
 * by fetching only the rows added since the last look.
 *
 * Why: every dashboard card refreshes on its own schedule (sharedCache, 1 to 5 min), and each refresh rebuilt its data
 * by paging through the WHOLE table (~15k rows, ~23 columns, ~10 MB of JSON). The 30-60 s per-instance memo almost
 * never hit on Cloudflare, where requests spread over many short-lived isolates, so an open admin tab pulled the table
 * from Supabase ~7 times an hour: 8 GB of egress in a month against the free plan's 5 GB (8 Nov 2026).
 *
 * Now:
 * - the rows live in this isolate's memory, and on Cloudflare also gzipped in Workers KV (PAGES binding), which isn't
 *   Supabase egress, so a fresh isolate starts from KV instead of the database;
 * - a look at most every SYNC_MS fetches rows with created_at after the newest row held (minus OVERLAP_MS for late
 *   inserts, de-duplicated by id): usually a handful of rows;
 * - every FULL_MS the whole table is read once more, which also drops rows deleted since (learner resets call
 *   invalidateEventStore() to drop the copy at once).
 *
 * Memory (7 Dec 2026: two admin cards landing on one cold isolate each restored the copy as ~26k row objects, ~31 MB
 * plus the 13 MB JSON text, and the isolate hit Workers' 128 MB limit): the copy is columnar. Every text column is an
 * index into one shared string list (a user agent, path or visitor id is held once however many rows carry it),
 * numbers sit in typed arrays, and only id, created_at and metadata are per row. Callers read cells by index or
 * materialise just the rows they need (rowAt). At most one load (KV restore or full read) runs per isolate: a request
 * that finds one in flight waits for its settled result instead of starting a second copy (it polls; it never awaits
 * the other request's promise, which Workers forbids).
 *
 * Outside Cloudflare (next dev, Vercel) there's no KV: memory only, same rules.
 *
 * Size: with the retention job on (cloudflare/analytics-retention.ts, rule in lib/analytics/retention.ts) the table, and
 * so this copy, holds anonymous rows of the last ~185 days only (plus every signed-in browser's rows and the events
 * behind all-time numbers); a browser's archived history is answered by analytics_visitor_first_seen.
 */

/** Every column the Learners dataset (EVENT_COLS) and the Traffic report (COLUMNS) read. */
export const EVENT_COLUMNS =
  "id,event_type,page_path,page_title,visitor_id,session_id,referrer,referrer_domain,utm_source,utm_medium,utm_campaign,user_agent,device_type,browser,os,screen_width,screen_height,country,city,ip_address,created_at,duration,metadata,user_id";

export type StoredEvent = Record<string, unknown> & { id: string; created_at: string };

/** text columns: an index into Snapshot.dict, -1 = null */
export const STR_COLS = [
  "event_type",
  "page_path",
  "page_title",
  "visitor_id",
  "session_id",
  "referrer",
  "referrer_domain",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "user_agent",
  "device_type",
  "browser",
  "os",
  "country",
  "city",
  "ip_address",
  "user_id",
] as const;
/** numeric columns: NaN = null */
export const NUM_COLS = ["screen_width", "screen_height", "duration"] as const;
export type StrCol = (typeof STR_COLS)[number];
export type NumCol = (typeof NUM_COLS)[number];

/** The copy: row i (oldest first, by created_at then id) is read across the columns at index i. Never mutated. */
export type Snapshot = {
  n: number;
  /** when the table was last read whole / last synced */
  full: number;
  synced: number;
  /** every distinct text value (append-only, shared by the snapshots that grew from one full read) */
  dict: string[];
  id: string[];
  created_at: string[];
  /** Date.parse(created_at) */
  t: Float64Array;
  s: Record<StrCol, Int32Array>;
  num: Record<NumCol, Float64Array>;
  metadata: (Record<string, unknown> | null)[];
};

/** cell of a text column (null for null) */
export const str = (snap: Snapshot, col: StrCol, i: number): string | null => {
  const k = snap.s[col][i];
  return k < 0 ? null : snap.dict[k];
};

const numAt = (a: Float64Array, i: number): number | null => (Number.isNaN(a[i]) ? null : a[i]);

/** Row i as Supabase returned it (columns in EVENT_COLUMNS order); metadata is the copy's own object, read-only. */
export function rowAt(snap: Snapshot, i: number): StoredEvent {
  const s = snap.s;
  const d = snap.dict;
  const at = (a: Int32Array) => (a[i] < 0 ? null : d[a[i]]);
  return {
    id: snap.id[i],
    event_type: at(s.event_type),
    page_path: at(s.page_path),
    page_title: at(s.page_title),
    visitor_id: at(s.visitor_id),
    session_id: at(s.session_id),
    referrer: at(s.referrer),
    referrer_domain: at(s.referrer_domain),
    utm_source: at(s.utm_source),
    utm_medium: at(s.utm_medium),
    utm_campaign: at(s.utm_campaign),
    user_agent: at(s.user_agent),
    device_type: at(s.device_type),
    browser: at(s.browser),
    os: at(s.os),
    screen_width: numAt(snap.num.screen_width, i),
    screen_height: numAt(snap.num.screen_height, i),
    country: at(s.country),
    city: at(s.city),
    ip_address: at(s.ip_address),
    created_at: snap.created_at[i],
    duration: numAt(snap.num.duration, i),
    metadata: snap.metadata[i],
    user_id: at(s.user_id),
  };
}

/** Indexes of the rows with created_at in [fromIso, toIso) (string comparison, as the rows' own text). */
export function windowIndexes(snap: Snapshot, fromIso: string, toIso: string): number[] {
  const out: number[] = [];
  const c = snap.created_at;
  for (let i = 0; i < snap.n; i++) if (c[i] >= fromIso && c[i] < toIso) out.push(i);
  return out;
}

/* ───────────────────────────── building ───────────────────────────── */

type Raw = Record<string, unknown>;

/** Columnar rows in arrival order, interning text into `dict` (the strings of rows already held keep their index). */
class Builder {
  id: string[] = [];
  created_at: string[] = [];
  s = Object.fromEntries(STR_COLS.map((c) => [c, [] as number[]])) as Record<StrCol, number[]>;
  num = Object.fromEntries(NUM_COLS.map((c) => [c, [] as number[]])) as Record<NumCol, number[]>;
  metadata: (Record<string, unknown> | null)[] = [];
  private index = new Map<string, number>();
  constructor(readonly dict: string[]) {}
  private intern(v: unknown): number {
    if (v == null) return -1;
    const text = typeof v === "string" ? v : String(v);
    let k = this.index.get(text);
    if (k === undefined) {
      k = this.dict.length;
      this.dict.push(text);
      this.index.set(text, k);
    }
    return k;
  }
  add(r: Raw) {
    this.id.push(r.id as string);
    this.created_at.push(r.created_at as string);
    for (const c of STR_COLS) this.s[c].push(this.intern(r[c]));
    for (const c of NUM_COLS) this.num[c].push(typeof r[c] === "number" ? (r[c] as number) : NaN);
    this.metadata.push((r.metadata ?? null) as Record<string, unknown> | null);
  }
  get n() {
    return this.id.length;
  }
}

/** byTime as the row copy sorted: created_at (localeCompare) then id */
const cmpAt = (ca: string, ia: string, cb: string, ib: string) => ca.localeCompare(cb) || ia.localeCompare(ib);

/** A snapshot of `b`'s rows in `order` (indexes into b), after `prefix` rows of `base` (same dict). */
function assemble(dict: string[], full: number, synced: number, b: Builder, order: number[], base?: { snap: Snapshot; keep: number }): Snapshot {
  const keep = base?.keep ?? 0;
  const n = keep + order.length;
  const id = new Array<string>(n);
  const created_at = new Array<string>(n);
  const t = new Float64Array(n);
  const metadata = new Array<Record<string, unknown> | null>(n);
  const s = {} as Record<StrCol, Int32Array>;
  const num = {} as Record<NumCol, Float64Array>;
  for (const c of STR_COLS) {
    s[c] = new Int32Array(n);
    if (keep) s[c].set(base!.snap.s[c].subarray(0, keep));
  }
  for (const c of NUM_COLS) {
    num[c] = new Float64Array(n);
    if (keep) num[c].set(base!.snap.num[c].subarray(0, keep));
  }
  if (keep) {
    const p = base!.snap;
    t.set(p.t.subarray(0, keep));
    for (let i = 0; i < keep; i++) {
      id[i] = p.id[i];
      created_at[i] = p.created_at[i];
      metadata[i] = p.metadata[i];
    }
  }
  for (let j = 0; j < order.length; j++) {
    const i = keep + j;
    const k = order[j];
    id[i] = b.id[k];
    created_at[i] = b.created_at[k];
    t[i] = Date.parse(b.created_at[k]);
    metadata[i] = b.metadata[k];
    for (const c of STR_COLS) s[c][i] = b.s[c][k];
    for (const c of NUM_COLS) num[c][i] = b.num[c][k];
  }
  return { n, full, synced, dict, id, created_at, t, s, num, metadata };
}

/* ───────────────────────────── Workers KV ───────────────────────────── */

const KEY = "admin:analytics-events:v2";
/** the row-object copy before 7 Dec 2026, dropped by invalidateEventStore() while it may still sit in KV */
const OLD_KEY = "admin:analytics-events:v1";
const SYNC_MS = 20_000;
// a full read is the whole table (~23 MB of JSON): once a day, not every 3 h (Supabase egress, Dec 2026)
const FULL_MS = 24 * 3600_000;
const OVERLAP_MS = 30 * 60_000;
const KV_WRITE_MS = 60_000;
const PAGE = 1000;
const PARALLEL = 6;
/** a load another request started this long ago is presumed dead (its request was cancelled): load anyway */
const LOAD_WAIT_MS = 15_000;
const POLL_MS = 25;

type Kv = {
  get(key: string, type: "arrayBuffer"): Promise<ArrayBuffer | null>;
  put(key: string, value: ArrayBuffer | Uint8Array, opts?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
};
const kv = (): Kv | undefined =>
  (globalThis as unknown as Record<symbol, { env?: { PAGES?: Kv } } | undefined>)[Symbol.for("__cloudflare-context__")]?.env?.PAGES;

async function pipe(data: BufferSource, stream: CompressionStream | DecompressionStream): Promise<ArrayBuffer> {
  return new Response(new Blob([data]).stream().pipeThrough(stream)).arrayBuffer();
}

/** KV form: plain arrays (JSON), t left out (re-derived), nulls as -1 / null */
type Stored = {
  v: 2;
  full: number;
  synced: number;
  dict: string[];
  id: string[];
  created_at: string[];
  s: number[][];
  num: (number | null)[][];
  metadata: (Record<string, unknown> | null)[];
};

async function kvRead(): Promise<Snapshot | null> {
  const store = kv();
  if (!store) return null;
  let buf: ArrayBuffer | null = await store.get(KEY, "arrayBuffer");
  if (!buf) return null;
  let text: string | null = new TextDecoder().decode(await pipe(buf, new DecompressionStream("gzip")));
  buf = null;
  const st = JSON.parse(text) as Stored;
  text = null;
  if (st?.v !== 2 || typeof st.full !== "number" || !Array.isArray(st.id) || st.s?.length !== STR_COLS.length || st.num?.length !== NUM_COLS.length) return null;
  const n = st.id.length;
  const s = {} as Record<StrCol, Int32Array>;
  STR_COLS.forEach((c, j) => {
    s[c] = Int32Array.from(st.s[j]);
    st.s[j] = [];
  });
  const num = {} as Record<NumCol, Float64Array>;
  NUM_COLS.forEach((c, j) => {
    const a = new Float64Array(n);
    const src = st.num[j];
    for (let i = 0; i < n; i++) a[i] = src[i] == null ? NaN : (src[i] as number);
    num[c] = a;
    st.num[j] = [];
  });
  const t = new Float64Array(n);
  for (let i = 0; i < n; i++) t[i] = Date.parse(st.created_at[i]);
  return { n, full: st.full, synced: st.synced, dict: st.dict, id: st.id, created_at: st.created_at, t, s, num, metadata: st.metadata };
}

let lastKvWrite = 0;
async function kvWrite(snap: Snapshot): Promise<void> {
  const store = kv();
  if (!store) return;
  lastKvWrite = Date.now();
  const n = snap.n;
  const st: Stored = {
    v: 2,
    full: snap.full,
    synced: snap.synced,
    // only the strings this snapshot's rows use (merges append; a full read starts a fresh list)
    dict: snap.dict,
    id: snap.id.slice(0, n),
    created_at: snap.created_at.slice(0, n),
    s: STR_COLS.map((c) => Array.from(snap.s[c])),
    num: NUM_COLS.map((c) => Array.from(snap.num[c], (x) => (Number.isNaN(x) ? null : x))),
    metadata: snap.metadata.slice(0, n),
  };
  const gz = await pipe(new TextEncoder().encode(JSON.stringify(st)), new CompressionStream("gzip"));
  await store.put(KEY, gz, { expirationTtl: 86_400 });
}

/* ───────────────────────────── reading the table ───────────────────────────── */

async function readFull(now: number): Promise<Snapshot> {
  const head = await supabase.from("analytics_events").select("id", { count: "exact", head: true });
  if (head.error) throw new Error(`analytics_events: ${head.error.message}`);
  const total = head.count ?? 0;
  const offsets: number[] = [];
  for (let o = 0; o < total; o += PAGE) offsets.push(o);
  // each page goes into the columns as it arrives (pages can overlap if rows arrive mid-read: first copy wins)
  const dict: string[] = [];
  const b = new Builder(dict);
  const pageRows: number[][] = new Array(offsets.length);
  for (let i = 0; i < offsets.length; i += PARALLEL) {
    await Promise.all(
      offsets.slice(i, i + PARALLEL).map(async (o, j) => {
        const { data, error } = await supabase
          .from("analytics_events")
          .select(EVENT_COLUMNS)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(o, o + PAGE - 1);
        if (error) throw new Error(`analytics_events: ${error.message}`);
        const idx: number[] = [];
        for (const r of (data ?? []) as unknown as Raw[]) {
          idx.push(b.n);
          b.add(r);
        }
        pageRows[i + j] = idx;
      })
    );
  }
  const seen = new Set<string>();
  const order: number[] = [];
  for (const p of pageRows)
    for (const k of p) {
      if (seen.has(b.id[k])) continue;
      seen.add(b.id[k]);
      order.push(k);
    }
  order.sort((x, y) => cmpAt(b.created_at[x], b.id[x], b.created_at[y], b.id[y]));
  return assemble(dict, now, now, b, order);
}

async function readSince(iso: string): Promise<Raw[]> {
  const out: Raw[] = [];
  for (let o = 0; ; o += PAGE) {
    const { data, error } = await supabase
      .from("analytics_events")
      .select(EVENT_COLUMNS)
      .gte("created_at", iso)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(o, o + PAGE - 1);
    if (error) throw new Error(`analytics_events: ${error.message}`);
    out.push(...((data ?? []) as unknown as Raw[]));
    if ((data?.length ?? 0) < PAGE) return out;
  }
}

/** Rows newer than the copy, de-duplicated by id against the overlap, placed in order (only the tail moves). */
function merge(snap: Snapshot, fresh: Raw[], now: number): { snap: Snapshot; added: number } {
  const same = { snap: { ...snap, synced: now }, added: 0 };
  if (!fresh.length) return same;
  const cut = fresh[0].created_at as string;
  const held = new Set<string>();
  for (let i = snap.n - 1; i >= 0 && snap.created_at[i] >= cut; i--) held.add(snap.id[i]);
  const add = fresh.filter((r) => !held.has(r.id as string));
  if (!add.length) return same;
  // the new strings go after the old ones in the same list: rows already held keep their indexes
  const b = new Builder(snap.dict);
  // the held rows that sort after the earliest new one are re-placed together with the new rows
  const firstNew = add.reduce((m, r) => (cmpAt(r.created_at as string, r.id as string, m.created_at as string, m.id as string) < 0 ? r : m), add[0]);
  let keep = snap.n;
  while (keep > 0 && cmpAt(snap.created_at[keep - 1], snap.id[keep - 1], firstNew.created_at as string, firstNew.id as string) > 0) keep--;
  for (let i = keep; i < snap.n; i++) b.add(rowAt(snap, i));
  for (const r of add) b.add(r);
  const order = Array.from({ length: b.n }, (_, k) => k).sort((x, y) => cmpAt(b.created_at[x], b.id[x], b.created_at[y], b.id[y]));
  return { snap: assemble(snap.dict, snap.full, now, b, order, { snap, keep }), added: add.length };
}

/* ───────────────────────────── the isolate's copy ───────────────────────────── */

// Workers: `mem` holds a settled snapshot only, and a request never awaits a promise another request created (it fails
// once that request ends). A load in flight is announced by `loading` (its start time): other requests poll for its
// result rather than loading a second copy next to it.
let mem: Snapshot | null = null;
let loading = 0;
let syncing = 0;
/** bumped by invalidateEventStore(): a load or sync that started before it doesn't put its copy back */
let generation = 0;

const usable = (s: Snapshot | null, now = Date.now()): s is Snapshot => !!s && now - s.full < FULL_MS;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** another request is loading the copy: wait for it to land (or to fail / be presumed dead) */
async function awaitOtherLoad(): Promise<Snapshot | null> {
  while (loading && Date.now() - loading < LOAD_WAIT_MS) {
    await sleep(POLL_MS);
    if (usable(mem)) return mem;
  }
  return usable(mem) ? mem : null;
}

/** rows added since `snap` was synced, merged in */
async function sync(snap: Snapshot): Promise<{ snap: Snapshot; added: number }> {
  const newest = snap.n ? Date.parse(snap.created_at[snap.n - 1]) : snap.full;
  return merge(snap, await readSince(new Date(newest - OVERLAP_MS).toISOString()), Date.now());
}

function keep(snap: Snapshot, changed: boolean, gen: number): Snapshot {
  if (gen !== generation) return snap;
  // a newer copy may have landed meanwhile (another request's sync): keep the one synced last
  if (!mem || mem.full < snap.full || mem.synced <= snap.synced) mem = snap;
  if (changed && Date.now() - lastKvWrite > KV_WRITE_MS) background(kvWrite(snap));
  return snap;
}

/**
 * No usable copy in this isolate: restore it from KV (else read the table whole) and bring it up to date. One at a
 * time per isolate: `loading` stays set until the copy is in `mem`, and a request that finds it set waits for that.
 */
async function load(): Promise<Snapshot> {
  if (loading && Date.now() - loading < LOAD_WAIT_MS) {
    const got = await awaitOtherLoad();
    if (got) return Date.now() - got.synced < SYNC_MS ? got : refresh();
  }
  const mine = Date.now();
  const gen = generation;
  loading = mine;
  try {
    const stored = await kvRead().catch(() => null);
    if (!usable(stored)) return keep(await readFull(Date.now()), true, gen);
    if (Date.now() - stored.synced < SYNC_MS) return keep(stored, false, gen);
    const r = await sync(stored);
    return keep(r.snap, r.added > 0, gen);
  } finally {
    if (loading === mine) loading = 0;
  }
}

async function refresh(): Promise<Snapshot> {
  const now = Date.now();
  if (!usable(mem, now)) return load();
  // another request is already fetching the newest rows: this copy is at most a sync or two behind
  if (syncing && now - syncing < LOAD_WAIT_MS && now - mem.synced < 3 * SYNC_MS) return mem;
  const mine = now;
  const gen = generation;
  syncing = mine;
  try {
    const r = await sync(mem);
    return keep(r.snap, r.added > 0, gen);
  } finally {
    if (syncing === mine) syncing = 0;
  }
}

/** The copy of every analytics event (oldest first), at most SYNC_MS behind the database. Callers filter themselves. */
export async function eventSnapshot(): Promise<Snapshot> {
  if (mem && Date.now() - mem.synced < SYNC_MS && Date.now() - mem.full < FULL_MS) return mem;
  return refresh();
}

/** Every analytics event as row objects (oldest first). Materialises the whole table: prefer eventSnapshot(). */
export async function allEvents(): Promise<StoredEvent[]> {
  const snap = await eventSnapshot();
  return Array.from({ length: snap.n }, (_, i) => rowAt(snap, i));
}

/**
 * Whether this isolate already holds the copy (no load needed; eventSnapshot() then costs at most one small
 * incremental read). Callers that need only a short recent window read that window from Supabase when it doesn't,
 * rather than pulling the whole copy from KV for a few hundred rows.
 */
export const eventsHeld = (): boolean => usable(mem);

/** Drop every copy (after rows were deleted, e.g. a learner reset); the next read loads the table again. */
export function invalidateEventStore(): void {
  mem = null;
  generation++;
  loading = 0;
  syncing = 0;
  const store = kv();
  if (store) {
    background(store.delete(KEY));
    background(store.delete(OLD_KEY));
  }
}
