import "server-only";
import { adminEmails } from "@/lib/admin/auth";
import { supabase } from "@/lib/supabase";
import { eventSnapshot, invalidateEventStore, rowAt, str } from "@/lib/admin/eventStore";
import { isLikelyBot } from "@/lib/admin/traffic/model";
import { isCourseVisit } from "@/lib/learn/paths";
import type { Features } from "./types";

/**
 * Raw learner data, loaded once and shared by every learner/course report for 30 s.
 * The data set is small (tens of learners, ~100 progress rows, a few thousand learn events), so
 * the reports aggregate in memory; each table is read in parallel pages of 1000.
 */

export type ProgressRow = {
  id: string;
  user_id: string;
  course_id: string;
  week: string;
  lesson_slug: string;
  status: string | null;
  progress_percentage: number | null;
  time_spent: number | null;
  scroll_position: number | null;
  started_at: string | null;
  completed_at: string | null;
  last_accessed_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  // migration 20261014 (optional)
  completed_stages?: string[] | null;
  last_stage?: string | null;
  max_progress?: number | null;
};

export type EventRow = {
  id: string;
  event_type: string;
  page_path: string | null;
  page_title: string | null;
  visitor_id: string | null;
  session_id: string | null;
  referrer: string | null;
  referrer_domain: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  user_agent: string | null;
  device_type: string | null;
  browser: string | null;
  os: string | null;
  screen_width: number | null;
  screen_height: number | null;
  country: string | null;
  city: string | null;
  created_at: string;
  duration: number | null;
  metadata: Record<string, unknown> | null;
  user_id: string | null;
};

export type AuthUser = {
  id: string;
  email: string;
  name: string | null;
  avatar: string | null;
  provider: string | null;
  createdAt: string | null;
  lastSignInAt: string | null;
};

export type ProfileRow = {
  id: string;
  full_name: string | null;
  avatar_url: string | null;
  created_at: string | null;
  last_seen_at: string | null;
  total_lessons_completed: number | null;
  total_time_spent: number | null;
  current_streak: number | null;
  longest_streak: number | null;
  xp?: number | null;
  game_done?: Record<string, number> | null;
};

export type Dataset = {
  loadedAt: number;
  users: AuthUser[];
  profiles: Map<string, ProfileRow>;
  progress: ProgressRow[];
  streaks: { user_id: string; activity_date: string; lessons_completed: number | null; time_spent: number | null }[];
  assessments: { id: string; course_id: string; week: string; lesson_slug: string; title: string; total_questions: number | null }[];
  answers: { user_id: string; assessment_id: string; question_number: number; selected_option: string; created_at: string; updated_at: string | null }[];
  notes: { id: string; user_id: string; course_id: string; week: string; lesson_slug: string; created_at: string }[];
  bookmarks: { id: string; user_id: string; course_id: string; week: string; lesson_slug: string; created_at: string }[];
  comments: { id: string; user_id: string; course_id: string; week: string; lesson_slug: string; created_at: string }[];
  /** learn-path events + every event of a signed-in user, bots removed, oldest first */
  events: EventRow[];
  trials: { user_id: string; week: string; part: number; score: number; total: number; passed: boolean; finished_at: string | null; started_at: string }[];
  admins: Set<string>;
  features: Features;
};

const PAGE = 1000;

type PgError = { code?: string; message?: string; details?: string | null } | null;
function isMissing(error: PgError): boolean {
  if (!error) return false;
  if (["42P01", "42703", "PGRST204", "PGRST205"].includes(error.code || "")) return true;
  return /does not exist|could not find the/i.test(`${error.message ?? ""} ${error.details ?? ""}`);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Builder = any;

/** Read every row of a query in parallel pages. `optional` tables that don't exist return []. */
async function readAll<T>(table: string, columns: string, apply: (q: Builder) => Builder = (q) => q, optional = false): Promise<T[]> {
  if (optional) {
    // HEAD requests don't surface "table not found"; probe with a tiny GET first
    const probe = await supabase.from(table).select("id").limit(1);
    if (probe.error) {
      if (isMissing(probe.error)) return [];
      throw new Error(`${table}: ${probe.error.message}`);
    }
  }
  const head = await apply(supabase.from(table).select(columns, { count: "exact", head: true }));
  if (head.error) {
    if (optional && isMissing(head.error)) return [];
    throw new Error(`${table}: ${head.error.message}`);
  }
  const total: number = head.count ?? 0;
  if (!total) return [];
  const pages = Math.ceil(total / PAGE);
  const results = await Promise.all(
    Array.from({ length: pages }, (_, i) => apply(supabase.from(table).select(columns)).order("id").range(i * PAGE, i * PAGE + PAGE - 1))
  );
  const out: T[] = [];
  for (const r of results) {
    if (r.error) throw new Error(`${table}: ${r.error.message}`);
    out.push(...((r.data || []) as T[]));
  }
  return out;
}

async function listAuthUsers(): Promise<AuthUser[]> {
  const out: AuthUser[] = [];
  for (let page = 1; page < 50; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(`auth users: ${error.message}`);
    const users = data?.users || [];
    users.forEach((u) => {
      const meta = (u.user_metadata || {}) as Record<string, unknown>;
      out.push({
        id: u.id,
        email: u.email || "",
        name: (meta.full_name as string) || (meta.name as string) || null,
        avatar: (meta.avatar_url as string) || (meta.picture as string) || null,
        provider: (u.app_metadata?.provider as string) || null,
        createdAt: u.created_at || null,
        lastSignInAt: u.last_sign_in_at || null,
      });
    });
    if (users.length < 1000) break;
  }
  return out;
}

/** signed-in rows and course pages from the shared copy (eventStore.ts): only those rows become objects */
async function learnerEvents(): Promise<EventRow[]> {
  const snap = await eventSnapshot();
  const course = new Map<number, boolean>();
  const out: EventRow[] = [];
  for (let i = 0; i < snap.n; i++) {
    let keep = !!str(snap, "user_id", i);
    if (!keep) {
      const p = snap.s.page_path[i];
      let c = course.get(p);
      if (c === undefined) course.set(p, (c = isCourseVisit(p < 0 ? null : snap.dict[p])));
      keep = c;
    }
    if (keep) out.push(rowAt(snap, i) as unknown as EventRow);
  }
  return out;
}

async function load(): Promise<Dataset> {
  const admins = new Set(await adminEmails());
  const [users, profiles, progress, streaks, assessments, answers, notes, bookmarks, comments, events, trials] = await Promise.all([
    listAuthUsers(),
    readAll<ProfileRow>("user_profiles", "*"),
    readAll<ProgressRow>("learning_progress", "*"),
    readAll<Dataset["streaks"][number]>("learning_streaks", "id,user_id,activity_date,lessons_completed,time_spent"),
    readAll<Dataset["assessments"][number]>("mcq_assessments", "id,course_id,week,lesson_slug,title,total_questions"),
    readAll<Dataset["answers"][number]>("mcq_user_answers", "id,user_id,assessment_id,question_number,selected_option,created_at,updated_at"),
    readAll<Dataset["notes"][number]>("content_notes", "id,user_id,course_id,week,lesson_slug,created_at"),
    readAll<Dataset["bookmarks"][number]>("bookmarks", "id,user_id,course_id,week,lesson_slug,created_at"),
    readAll<Dataset["comments"][number]>("lesson_comments", "id,user_id,course_id,week,lesson_slug,created_at"),
    // signed-in rows and course pages, from the shared copy (eventStore.ts) instead of a full table read each time
    learnerEvents(),
    readAll<Dataset["trials"][number]>("trial_attempts", "id,user_id,week,part,score,total,passed,finished_at,started_at", (q) => q, true),
  ]);

  const cleanEvents = events
    // signed-in rows are people; anonymous rows go through the bot filter
    .filter((e) => (e.user_id || !isLikelyBot(e)) && !(e.page_path || "").startsWith("/admin"))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));

  const sampleProgress = progress[0] as ProgressRow | undefined;
  const sampleProfile = profiles[0];
  const learnEvents = cleanEvents.some((e) => e.event_type === "event" && typeof e.metadata?.name === "string" && /^(lesson_open|stage_reach|stage_done|lesson_complete)$/.test(String(e.metadata?.name)));

  let reviewCards = false;
  {
    const { error } = await supabase.from("review_cards").select("id").limit(1);
    reviewCards = !error;
  }
  let trialAttempts = false;
  {
    const { error } = await supabase.from("trial_attempts").select("id").limit(1);
    trialAttempts = !error;
  }

  return {
    loadedAt: Date.now(),
    users,
    profiles: new Map(profiles.map((p) => [p.id, p])),
    progress: progress.filter((p) => p.user_id && p.week && p.lesson_slug),
    streaks,
    assessments,
    answers,
    notes,
    bookmarks,
    comments,
    events: cleanEvents,
    trials,
    admins,
    features: {
      stageColumns: !!sampleProgress && "completed_stages" in sampleProgress,
      gameColumns: !!sampleProfile && "xp" in sampleProfile,
      trialAttempts,
      reviewCards,
      learnEvents,
      pageLeave: cleanEvents.some((e) => e.event_type === "page_leave"),
    },
  };
}

/* ───────────────────────────── one learner ───────────────────────────── */

/** analytics_events columns a learner's rows carry (eventStore.ts COLS minus ip_address) */
const EVENT_COLS =
  "id,event_type,page_path,page_title,visitor_id,session_id,referrer,referrer_domain,utm_source,utm_medium,utm_campaign,user_agent,device_type,browser,os,screen_width,screen_height,country,city,created_at,duration,metadata,user_id";

/** Every row of a query in id order (or `order`), paged by 1000 one after another (one learner: usually one page). */
async function readUser<T>(table: string, columns: string, userCol: string, userId: string, opts: { optional?: boolean; order?: [string, string?]; extra?: (q: Builder) => Builder } = {}): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    let q: Builder = supabase.from(table).select(columns).eq(userCol, userId);
    if (opts.extra) q = opts.extra(q);
    const [a, b] = opts.order ?? ["id"];
    q = q.order(a, { ascending: true });
    if (b) q = q.order(b, { ascending: true });
    const { data, error } = await q.range(from, from + PAGE - 1);
    if (error) {
      if (opts.optional && isMissing(error)) return [];
      throw new Error(`${table}: ${error.message}`);
    }
    out.push(...((data || []) as T[]));
    if ((data?.length ?? 0) < PAGE) return out;
  }
}

async function exists(q: Builder): Promise<boolean> {
  const { data, error } = await q.limit(1);
  if (error) throw new Error(error.message);
  return (data?.length ?? 0) > 0;
}

/**
 * Features as load() works them out over the whole tables, without reading them: a column probe on each table's first
 * row (the row load() samples), and the event flags from one signed-in row each (signed-in rows always pass the bot
 * filter). Only when no signed-in row qualifies does the flag need the anonymous rows: then the shared copy decides.
 */
async function userFeatures(): Promise<Features> {
  const notAdmin = (q: Builder) => q.not("user_id", "is", null).or("page_path.is.null,page_path.not.like./admin*");
  const [p0, prof0, reviewCards, trialAttempts, learnSigned, leaveSigned] = await Promise.all([
    supabase.from("learning_progress").select("*").order("id").limit(1),
    supabase.from("user_profiles").select("*").order("id").limit(1),
    supabase.from("review_cards").select("id").limit(1).then((r) => !r.error),
    supabase.from("trial_attempts").select("id").limit(1).then((r) => !r.error),
    exists(notAdmin(supabase.from("analytics_events").select("id").eq("event_type", "event").in("metadata->>name", ["lesson_open", "stage_reach", "stage_done", "lesson_complete"]))),
    exists(notAdmin(supabase.from("analytics_events").select("id").eq("event_type", "page_leave"))),
  ]);
  if (p0.error) throw new Error(`learning_progress: ${p0.error.message}`);
  if (prof0.error) throw new Error(`user_profiles: ${prof0.error.message}`);
  const sampleProgress = p0.data?.[0] as ProgressRow | undefined;
  const sampleProfile = prof0.data?.[0] as ProfileRow | undefined;
  const full = learnSigned && leaveSigned ? null : (await getDataset()).features;
  return {
    stageColumns: !!sampleProgress && "completed_stages" in sampleProgress,
    gameColumns: !!sampleProfile && "xp" in sampleProfile,
    trialAttempts,
    reviewCards,
    learnEvents: learnSigned || !!full?.learnEvents,
    pageLeave: leaveSigned || !!full?.pageLeave,
  };
}

/**
 * One learner's rows in the shape of the full Dataset (users = just them), read with a handful of indexed queries
 * instead of every table and the whole event history: a learner's page no longer waits for the full learner model.
 * Row order matches load() (id order; events by time then id), so the learner's model comes out the same. null =
 * no such auth user.
 */
export async function getUserDataset(userId: string): Promise<Dataset | null> {
  const [authRes, adminList, profiles, progress, streaks, assessments, answers, notes, bookmarks, comments, events, trials, features] = await Promise.all([
    supabase.auth.admin.getUserById(userId),
    adminEmails(),
    readUser<ProfileRow>("user_profiles", "*", "id", userId),
    readUser<ProgressRow>("learning_progress", "*", "user_id", userId),
    readUser<Dataset["streaks"][number]>("learning_streaks", "id,user_id,activity_date,lessons_completed,time_spent", "user_id", userId),
    readAll<Dataset["assessments"][number]>("mcq_assessments", "id,course_id,week,lesson_slug,title,total_questions"),
    readUser<Dataset["answers"][number]>("mcq_user_answers", "id,user_id,assessment_id,question_number,selected_option,created_at,updated_at", "user_id", userId),
    readUser<Dataset["notes"][number]>("content_notes", "id,user_id,course_id,week,lesson_slug,created_at", "user_id", userId),
    readUser<Dataset["bookmarks"][number]>("bookmarks", "id,user_id,course_id,week,lesson_slug,created_at", "user_id", userId),
    readUser<Dataset["comments"][number]>("lesson_comments", "id,user_id,course_id,week,lesson_slug,created_at", "user_id", userId),
    // the learner's own rows: signed-in rows skip the bot filter; /admin pages are left out as in load()
    readUser<EventRow>("analytics_events", EVENT_COLS, "user_id", userId, { order: ["created_at", "id"], extra: (q) => q.or("page_path.is.null,page_path.not.like./admin*") }),
    readUser<Dataset["trials"][number]>("trial_attempts", "id,user_id,week,part,score,total,passed,finished_at,started_at", "user_id", userId, { optional: true }),
    userFeatures(),
  ]);
  const u = authRes.data?.user;
  if (authRes.error || !u) {
    if (authRes.error && !/not.?found|404/i.test(`${authRes.error.message} ${(authRes.error as { status?: number }).status ?? ""}`)) throw new Error(`auth user: ${authRes.error.message}`);
    return null;
  }
  const meta = (u.user_metadata || {}) as Record<string, unknown>;
  return {
    loadedAt: Date.now(),
    users: [
      {
        id: u.id,
        email: u.email || "",
        name: (meta.full_name as string) || (meta.name as string) || null,
        avatar: (meta.avatar_url as string) || (meta.picture as string) || null,
        provider: (u.app_metadata?.provider as string) || null,
        createdAt: u.created_at || null,
        lastSignInAt: u.last_sign_in_at || null,
      },
    ],
    profiles: new Map(profiles.map((p) => [p.id, p])),
    progress: progress.filter((p) => p.user_id && p.week && p.lesson_slug),
    streaks,
    assessments,
    answers,
    notes,
    bookmarks,
    comments,
    events,
    trials,
    admins: new Set(adminList),
    features,
  };
}

const TTL = 30_000;
// Workers: a request must never await a promise another request created (it fails once that request ends), so only
// settled values are shared across requests; concurrent misses each compute.
let cache: { at: number; value: Dataset } | null = null;

export async function getDataset(opts: { fresh?: boolean } = {}): Promise<Dataset> {
  if (!opts.fresh && cache && Date.now() - cache.at < TTL) return cache.value;
  const value = await load();
  cache = { at: Date.now(), value };
  return value;
}

/** Drop the cache (after a reset). */
export function invalidateDataset() {
  cache = null;
  invalidateEventStore();
}
