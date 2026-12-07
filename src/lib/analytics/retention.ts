/**
 * Retention rule for analytics_events (owner-approved in principle 7 Dec 2026; deletions switched on only by the owner):
 * which rows the daily job (cloudflare/analytics-retention.ts) archives to R2 and then deletes, so the table, the
 * Supabase egress and the admin's in-memory copy (src/lib/admin/eventStore.ts) stay small on the free plan.
 *
 * A row is archived only when ALL of these hold:
 *   - it is anonymous (user_id is null): signed-in learners' history is kept for good (timelines, streaks, arena,
 *     review-due, readiness, share stats all read it with no time limit);
 *   - its browser never signed in (its visitor_id never carried a user_id): a learner's visits from before they signed
 *     up stay too (the learner page's first touch, "guests" vs known visitors);
 *   - it is not one of the KEEP_EVENTS, which feed all-time numbers: lecture_play (the public per-lecture view count,
 *     the lecture_stats() RPC) and stage_reach / stage_done (the all-time stage drop-off on /admin/course);
 *   - it is older than the cutoff: the start (UTC) of the day `days` days ago. 185 by default: the longest admin range
 *     besides 12 months is 90 days, and the Traffic report compares it with the 90 days before (so it reads ~180
 *     days); the shorts / lectures / publishing APIs accept up to 180 days. Every range up to 90 days (and its
 *     "vs previous period") reads only rows inside the window, so none of its numbers change.
 *
 * What the deleted rows still answer: analytics_visitor_first_seen keeps, per archived visitor, the first time it was
 * seen (Traffic's new vs returning and retention cohorts ask "seen before this window?") and its first row's source
 * fields (a learner who signs in later still gets their first touch). Everything else is in the R2 archive
 * (sdm-db-backups, archive/analytics_events/YYYY-MM/YYYY-MM-DD.ndjson.gz, outside the backups' 30-day expiry).
 *
 * Pure (no imports): the Worker's job, the admin code and the node tests share it.
 */

export const RETENTION_DEFAULT_DAYS = 185;
/** a typo can't cut into the 90-day ranges (below 182 days their "vs previous period" would change) */
export const RETENTION_MIN_DAYS = 100;
export const RETENTION_MAX_DAYS = 3650;

/** anonymous events kept for good: they feed all-time numbers (see above) */
export const KEEP_EVENTS: readonly string[] = ["lecture_play", "stage_reach", "stage_done"];

/** off: nothing runs. dry-run: the job reads and logs what it would archive and delete, writes nothing. on: it runs. */
export type RetentionMode = "off" | "dry-run" | "on";

export function retentionMode(v: string | null | undefined): RetentionMode {
  return v === "on" ? "on" : v === "dry-run" ? "dry-run" : "off";
}

export function retentionDays(v: string | null | undefined): number {
  const n = Math.floor(Number(v));
  if (!v || !Number.isFinite(n)) return RETENTION_DEFAULT_DAYS;
  return Math.min(RETENTION_MAX_DAYS, Math.max(RETENTION_MIN_DAYS, n));
}

const DAY = 86_400_000;

/** start (UTC) of the day `days` days before `now`: rows created before it may be archived */
export function retentionCutoff(now: number, days: number): number {
  return Math.floor((now - days * DAY) / DAY) * DAY;
}

export type RetentionRow = {
  id: string;
  created_at: string;
  user_id?: string | null;
  visitor_id?: string | null;
  event_type?: string | null;
  metadata?: Record<string, unknown> | null;
};

/** whether the rule archives this row (cutoffIso: retentionCutoff as an ISO string; learnerVisitors: every visitor_id that carried a user_id) */
export function isArchivable(r: RetentionRow, cutoffIso: string, learnerVisitors: Set<string>): boolean {
  if (r.user_id) return false;
  if (!r.created_at || Date.parse(r.created_at) >= Date.parse(cutoffIso)) return false;
  if (r.visitor_id && learnerVisitors.has(r.visitor_id)) return false;
  if (r.event_type === "event") {
    const name = r.metadata && typeof r.metadata.name === "string" ? r.metadata.name : null;
    if (name && KEEP_EVENTS.includes(name)) return false;
  }
  return true;
}

/** every visitor id that carried a user id (signed in at least once) */
export function learnerVisitorsOf(rows: Iterable<{ user_id?: string | null; visitor_id?: string | null }>): Set<string> {
  const out = new Set<string>();
  for (const r of rows) if (r.user_id && r.visitor_id) out.add(r.visitor_id);
  return out;
}

/** Columns of analytics_visitor_first_seen besides the dates: the visitor's first row's source (learner first touch). */
export const FIRST_TOUCH_COLS = ["page_path", "referrer", "referrer_domain", "utm_source", "utm_medium", "utm_campaign", "user_agent", "device_type", "country", "city"] as const;

export type FirstSeenRow = { visitor_id: string; first_seen: string; last_archived: string } & Record<(typeof FIRST_TOUCH_COLS)[number], string | null>;

/** One analytics_visitor_first_seen row per visitor of `rows` (archived rows): first and last time, first row's source. */
export function firstSeenRows(rows: (RetentionRow & Record<string, unknown>)[]): FirstSeenRow[] {
  const by = new Map<string, FirstSeenRow>();
  for (const r of rows) {
    const v = r.visitor_id;
    if (!v) continue;
    const cur = by.get(v);
    if (!cur) {
      const row = { visitor_id: v, first_seen: r.created_at, last_archived: r.created_at } as FirstSeenRow;
      for (const c of FIRST_TOUCH_COLS) row[c] = (r[c] as string | null | undefined) ?? null;
      by.set(v, row);
      continue;
    }
    if (Date.parse(r.created_at) < Date.parse(cur.first_seen)) {
      cur.first_seen = r.created_at;
      for (const c of FIRST_TOUCH_COLS) cur[c] = (r[c] as string | null | undefined) ?? null;
    }
    if (Date.parse(r.created_at) > Date.parse(cur.last_archived)) cur.last_archived = r.created_at;
  }
  return [...by.values()];
}

/** R2 key of one UTC day's archived rows */
export function archiveKey(createdAt: string): string {
  const day = new Date(Date.parse(createdAt)).toISOString().slice(0, 10);
  return `archive/analytics_events/${day.slice(0, 7)}/${day}.ndjson.gz`;
}

/**
 * For the admin's small print: when the job is on, anonymous rows before this instant may be archived (null when off).
 * Reads ANALYTICS_RETENTION / ANALYTICS_RETENTION_DAYS (wrangler vars; process.env on OpenNext).
 */
export function archivedBefore(env: Record<string, string | undefined>, now = Date.now()): number | null {
  if (retentionMode(env.ANALYTICS_RETENTION) !== "on") return null;
  return retentionCutoff(now, retentionDays(env.ANALYTICS_RETENTION_DAYS));
}
