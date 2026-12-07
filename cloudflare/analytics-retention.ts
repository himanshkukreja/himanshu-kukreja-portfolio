// Daily retention of analytics_events (rule and reasons: src/lib/analytics/retention.ts). From the Worker's hourly cron
// (cloudflare/worker.ts), once a day, and only when the owner sets ANALYTICS_RETENTION:
//   "dry-run"  reads what the rule would archive and logs it (rows, days, visitors, bytes); writes nothing anywhere;
//   "on"       for real, after that night's database backup succeeded:
//     1. old anonymous rows the rule picks, paged (ids first, then the full rows of those ids);
//     2. each UTC day's rows go to R2 (DB_BACKUPS = sdm-db-backups) as archive/analytics_events/YYYY-MM/YYYY-MM-DD.ndjson.gz,
//        merged with what that file already holds (a re-run or a late row never loses one), then read back: sha-256
//        and every id checked;
//     3. one analytics_visitor_first_seen row per archived browser (first time seen + first row's source; RPC
//        analytics_merge_first_seen, idempotent);
//     4. exactly the archived ids are deleted, with the rule's own guards in the query too (user_id is null, created_at
//        before the cutoff), and the count deleted must match;
//     5. a run report archive/analytics_events/_runs/YYYY-MM-DD.json (written last: a day without it runs again the next
//        hour), and the admin's KV copy of the table is dropped so fresh isolates load the smaller table.
// Any failure stops before the delete of the batch it concerns. The archive prefix is outside the bucket's 30-day
// lifecycle rule (backups/), so archived days are kept until the owner removes them.
//
// Plain fetch, no supabase-js (runs outside the OpenNext bundle, like db-backup.ts). The same code runs locally as a
// dry run: scripts/backup/retention-dry-run.mts.
import { gzipText, sha256Hex } from "./db-backup.ts";
import {
  archiveKey,
  firstSeenRows,
  isArchivable,
  KEEP_EVENTS,
  retentionCutoff,
  retentionDays,
  retentionMode,
  type RetentionMode,
  type RetentionRow,
} from "../src/lib/analytics/retention.ts";

export type ArchiveStore = {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, body: Uint8Array, contentType: string, sha256Hex: string): Promise<void>;
};

export type DayResult = { day: string; key: string; rows: number; held: number; bytes: number; sha256: string };

export type RetentionReport = {
  version: 1;
  mode: RetentionMode;
  startedAt: string;
  finishedAt: string;
  ms: number;
  days: number;
  cutoff: string;
  learnerVisitors: number;
  scanned: number;
  archivable: number;
  /** stopped at maxRows: the rest goes on the next run */
  more: boolean;
  visitors: number;
  rawBytes: number;
  files: DayResult[];
  firstSeen: number;
  deleted: number;
  ok: boolean;
  errors: string[];
};

type Opts = {
  supabaseUrl: string;
  serviceKey: string;
  mode: Exclude<RetentionMode, "off">;
  /** R2 (or a folder): required when mode is "on" */
  store?: ArchiveStore;
  now?: number;
  days?: number;
  /** rows archived per run at most (memory: the full rows of one run are held at once) */
  maxRows?: number;
  log?: (m: string) => void;
};

const PAGE = 1000;
const ID_CHUNK = 100;
const MERGE_CHUNK = 500;
const MAX_SCAN_PAGES = 400;

const dec = new TextDecoder();

async function gunzip(data: Uint8Array): Promise<string> {
  return dec.decode(await new Response(new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
}

const byTime = (a: { created_at: string; id: string }, b: { created_at: string; id: string }) =>
  Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id);

export async function runRetention(o: Opts): Promise<RetentionReport> {
  const started = Date.now();
  const now = o.now ?? started;
  const days = o.days ?? retentionDays(undefined);
  const cutoffMs = retentionCutoff(now, days);
  const cutoff = new Date(cutoffMs).toISOString();
  const maxRows = o.maxRows ?? 20_000;
  const log = o.log ?? (() => {});
  const base = o.supabaseUrl.replace(/\/+$/, "");
  const headers = { apikey: o.serviceKey, authorization: `Bearer ${o.serviceKey}` };
  const errors: string[] = [];
  const report: RetentionReport = {
    version: 1,
    mode: o.mode,
    startedAt: new Date(started).toISOString(),
    finishedAt: "",
    ms: 0,
    days,
    cutoff,
    learnerVisitors: 0,
    scanned: 0,
    archivable: 0,
    more: false,
    visitors: 0,
    rawBytes: 0,
    files: [],
    firstSeen: 0,
    deleted: 0,
    ok: false,
    errors,
  };
  if (o.mode === "on" && !o.store) throw new Error("analytics-retention: no archive store");

  async function call(method: string, path: string, init: { body?: unknown; prefer?: string } = {}): Promise<unknown> {
    let last = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      try {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: { ...headers, ...(init.body !== undefined ? { "content-type": "application/json" } : {}), ...(init.prefer ? { prefer: init.prefer } : {}) },
          body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        });
        const text = await res.text();
        if (res.ok) return text ? JSON.parse(text) : null;
        last = `${res.status} ${text.slice(0, 200)}`;
        // a DELETE is never retried blind: it may have run
        if (method === "DELETE" || (res.status < 500 && res.status !== 429)) break;
      } catch (e) {
        last = String(e);
        if (method === "DELETE") break;
      }
    }
    throw new Error(`${method} ${path.slice(0, 120)}: ${last}`);
  }
  const ids = (list: string[]) => `(${list.map((id) => encodeURIComponent(id)).join(",")})`;

  const finish = () => {
    report.finishedAt = new Date().toISOString();
    report.ms = Date.now() - started;
    report.ok = errors.length === 0;
    return report;
  };

  try {
    // 1a. every browser that ever signed in (their rows stay)
    const learners = new Set<string>();
    for (let after = "", page = 0; page < MAX_SCAN_PAGES; page++) {
      const rows = (await call(
        "GET",
        `/rest/v1/analytics_events?select=id,visitor_id&user_id=not.is.null&order=id.asc&limit=${PAGE}${after ? `&id=gt.${after}` : ""}`
      )) as { id: string; visitor_id: string | null }[];
      for (const r of rows) if (r.visitor_id) learners.add(r.visitor_id);
      if (rows.length < PAGE) break;
      after = rows[rows.length - 1].id;
    }
    report.learnerVisitors = learners.size;

    // 1b. candidate ids: anonymous, before the cutoff, not a kept event (the rest of the rule is checked here)
    const keep = KEEP_EVENTS.join(",");
    const filter =
      `user_id=is.null&created_at=lt.${encodeURIComponent(cutoff)}` +
      `&or=${encodeURIComponent(`(event_type.neq.event,metadata->>name.is.null,metadata->>name.not.in.(${keep}))`)}`;
    const picked: string[] = [];
    for (let offset = 0, page = 0; page < MAX_SCAN_PAGES; page++, offset += PAGE) {
      const rows = (await call(
        "GET",
        `/rest/v1/analytics_events?select=id,created_at,user_id,visitor_id,event_type,name:metadata->>name&${filter}&order=created_at.asc,id.asc&limit=${PAGE}&offset=${offset}`
      )) as (RetentionRow & { name?: string | null })[];
      report.scanned += rows.length;
      for (const r of rows) {
        if (picked.length >= maxRows) {
          report.more = true;
          break;
        }
        if (isArchivable({ ...r, metadata: r.name ? { name: r.name } : null }, cutoff, learners)) picked.push(r.id);
      }
      if (report.more || rows.length < PAGE) break;
    }

    // 1c. the full rows of those ids, checked against the rule again
    const full: (RetentionRow & Record<string, unknown>)[] = [];
    for (let i = 0; i < picked.length; i += ID_CHUNK) {
      const rows = (await call("GET", `/rest/v1/analytics_events?select=*&id=in.${ids(picked.slice(i, i + ID_CHUNK))}`)) as (RetentionRow & Record<string, unknown>)[];
      for (const r of rows) if (isArchivable(r, cutoff, learners)) full.push(r);
    }
    full.sort(byTime);
    report.archivable = full.length;
    report.visitors = new Set(full.map((r) => r.visitor_id).filter(Boolean)).size;

    // 2. one archive file per UTC day
    const byDay = new Map<string, typeof full>();
    for (const r of full) {
      const k = archiveKey(r.created_at);
      let a = byDay.get(k);
      if (!a) byDay.set(k, (a = []));
      a.push(r);
    }
    const seen = firstSeenRows(full);
    report.firstSeen = seen.length;

    for (const [key, rows] of byDay) {
      const day = key.slice(-20, -10);
      const lines = rows.map((r) => JSON.stringify(r) + "\n");
      report.rawBytes += lines.reduce((s, l) => s + l.length, 0);
      if (o.mode !== "on") {
        report.files.push({ day, key, rows: rows.length, held: rows.length, bytes: 0, sha256: "" });
        continue;
      }
      const store = o.store!;
      // merge with the day's file if a run already wrote one (same rows again, or rows that turned old since)
      const merged = new Map<string, Record<string, unknown> & { id: string; created_at: string }>();
      const prev = await store.get(key);
      if (prev) for (const l of (await gunzip(prev)).split("\n")) if (l) {
        const r = JSON.parse(l) as { id: string; created_at: string };
        merged.set(r.id, r);
      }
      for (const r of rows) if (!merged.has(r.id)) merged.set(r.id, r);
      const all = [...merged.values()].sort(byTime);
      const { gz } = await gzipText(all.map((r) => JSON.stringify(r)).join("\n") + "\n");
      const sha = await sha256Hex(gz);
      await store.put(key, gz, "application/gzip", sha);
      // read it back: same bytes, every row of this run in it
      const back = await store.get(key);
      if (!back || (await sha256Hex(back)) !== sha) throw new Error(`${key}: read-back sha-256 differs`);
      const held = new Set<string>();
      let n = 0;
      for (const l of (await gunzip(back)).split("\n")) if (l) {
        held.add((JSON.parse(l) as { id: string }).id);
        n++;
      }
      if (n !== all.length || rows.some((r) => !held.has(r.id))) throw new Error(`${key}: read back ${n} rows, expected ${all.length}`);
      report.files.push({ day, key, rows: rows.length, held: n, bytes: gz.byteLength, sha256: sha });
    }

    log(
      `analytics-retention (${o.mode}): cutoff ${cutoff} (${days} d), ${report.archivable} rows of ${report.visitors} browsers over ${byDay.size} days` +
        `${report.more ? " (more next run)" : ""}, ${(report.rawBytes / 1e6).toFixed(1)} MB of JSON; ${report.learnerVisitors} signed-in browsers kept`
    );
    if (o.mode !== "on" || !full.length) return finish();

    // 3. first seen + first touch per archived browser
    for (let i = 0; i < seen.length; i += MERGE_CHUNK) {
      const n = (await call("POST", "/rest/v1/rpc/analytics_merge_first_seen", { body: { p: seen.slice(i, i + MERGE_CHUNK) } })) as number;
      if (typeof n !== "number" || n !== Math.min(MERGE_CHUNK, seen.length - i)) throw new Error(`analytics_merge_first_seen wrote ${n}`);
    }

    // 4. delete exactly the archived ids (the rule's guards repeated in the query)
    for (let i = 0; i < full.length; i += ID_CHUNK) {
      const chunk = full.slice(i, i + ID_CHUNK).map((r) => r.id);
      const gone = (await call(
        "DELETE",
        `/rest/v1/analytics_events?id=in.${ids(chunk)}&user_id=is.null&created_at=lt.${encodeURIComponent(cutoff)}&select=id`,
        { prefer: "return=representation" }
      )) as { id: string }[];
      report.deleted += gone.length;
      const want = new Set(chunk);
      if (gone.some((g) => !want.has(g.id))) throw new Error("delete returned an id it was not given");
      // fewer is possible only if a row changed since it was read (e.g. a browser signed in): it is archived, not lost
      if (gone.length !== chunk.length) errors.push(`delete chunk ${i / ID_CHUNK}: ${gone.length} of ${chunk.length}`);
    }
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
  }
  return finish();
}

// ---- the Worker's side ----

type R2Object = { arrayBuffer(): Promise<ArrayBuffer>; json<T>(): Promise<T> };
type R2Like = {
  get(key: string): Promise<R2Object | null>;
  put(key: string, value: Uint8Array, opts?: { httpMetadata?: { contentType?: string }; sha256?: string }): Promise<unknown>;
};

export type RetentionEnv = {
  ANALYTICS_RETENTION?: string;
  ANALYTICS_RETENTION_DAYS?: string;
  DB_BACKUP?: string;
  DB_BACKUPS?: R2Like;
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  PAGES?: { delete(key: string): Promise<void> };
};

/** UTC hours tried: 00:07 UTC (05:37 IST), after the nightly backup (21-23 UTC); 01 and 02 if that one failed. A dry run: 00 only. */
export const RETENTION_HOURS = [0, 1, 2];

export const r2Store = (bucket: R2Like): ArchiveStore => ({
  async get(key) {
    const o = await bucket.get(key);
    return o ? new Uint8Array(await o.arrayBuffer()) : null;
  },
  async put(key, body, contentType, sha) {
    await bucket.put(key, body, { httpMetadata: { contentType }, sha256: sha });
  },
});

/** the admin's copy of the table in KV (src/lib/admin/eventStore.ts KEY; v1 = the row-object copy before 7 Dec 2026) */
const EVENT_STORE_KEYS = ["admin:analytics-events:v2", "admin:analytics-events:v1"];

/**
 * Called by the hourly cron. Does nothing unless ANALYTICS_RETENTION is "on" or "dry-run" (default: off; staging has
 * neither the var nor the bucket). "on" also needs the DB_BACKUPS bucket, DB_BACKUP="on" and last night's backup
 * manifest (backups/<UTC date of the night before>/manifest.json) to say ok: rows are deleted only while a full backup
 * from a few hours earlier holds them too.
 */
export async function maybeRetain(env: RetentionEnv, scheduledTime: number, log: (m: string) => void = console.log): Promise<RetentionReport | null> {
  const mode = retentionMode(env.ANALYTICS_RETENTION);
  if (mode === "off") return null;
  const now = scheduledTime || Date.now();
  const hour = new Date(now).getUTCHours();
  if (!(mode === "on" ? RETENTION_HOURS : RETENTION_HOURS.slice(0, 1)).includes(hour)) return null;
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    log("analytics-retention: SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY missing");
    return null;
  }
  const today = new Date(now).toISOString().slice(0, 10);
  const runKey = `archive/analytics_events/_runs/${today}.json`;
  if (mode === "on") {
    if (!env.DB_BACKUPS || env.DB_BACKUP !== "on") {
      log("analytics-retention: needs the DB_BACKUPS bucket and DB_BACKUP=on");
      return null;
    }
    const done = await env.DB_BACKUPS.get(runKey);
    if (done && (await done.json<{ ok?: boolean; more?: boolean }>().catch(() => null))?.ok) return null;
    const night = new Date(now - 86_400_000).toISOString().slice(0, 10);
    const backup = await env.DB_BACKUPS.get(`backups/${night}/manifest.json`);
    if (!backup || !(await backup.json<{ ok?: boolean }>().catch(() => null))?.ok) {
      log(`analytics-retention: backups/${night} is missing or has errors; not deleting anything`);
      return null;
    }
  }
  const report = await runRetention({
    supabaseUrl: env.SUPABASE_URL,
    serviceKey: env.SUPABASE_SERVICE_ROLE_KEY,
    mode,
    store: env.DB_BACKUPS ? r2Store(env.DB_BACKUPS) : undefined,
    now,
    days: retentionDays(env.ANALYTICS_RETENTION_DAYS),
    log,
  });
  if (mode === "on") {
    const body = new TextEncoder().encode(JSON.stringify(report, null, 1));
    await env.DB_BACKUPS!.put(runKey, body, { httpMetadata: { contentType: "application/json" }, sha256: await sha256Hex(body) });
    if (report.deleted && env.PAGES) await Promise.all(EVENT_STORE_KEYS.map((k) => env.PAGES!.delete(k).catch(() => {})));
  }
  if (!report.ok) console.error(`analytics-retention errors: ${report.errors.join(" | ")}`);
  else log(`analytics-retention (${mode}): ${mode === "on" ? `deleted ${report.deleted}` : `would delete ${report.archivable}`} rows in ${report.ms} ms`);
  return report;
}
