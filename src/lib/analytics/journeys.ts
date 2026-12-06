import type { SessionCourse } from "./courseFilter";
/**
 * Shapes of /api/admin/posthog/* (the /admin/journeys screens). Shared by the server routes, the
 * client screens and the dev preview fixtures. No runtime imports.
 */

export type PhStatus = {
  /** Server can query PostHog (personal key + project id present). */
  configured: boolean;
  /** Browser capture is on in this build (NEXT_PUBLIC_POSTHOG_KEY). */
  capture: boolean;
  /** GA4 measurement id present. */
  ga: boolean;
  region: "us" | "eu";
  uiHost: string;
  projectId: string | null;
  proxyPath: string;
  /** env vars still missing, in setup order */
  missing: string[];
};

export type NotConfigured = { configured: false; status: PhStatus };

export type StreamEvent = {
  id: string;
  t: string;
  event: string;
  /** human sentence, e.g. `Clicked "Start lesson"` */
  label: string;
  kind: TimelineKind;
  path: string | null;
  title: string | null;
  personId: string | null;
  who: string;
  identified: boolean;
  country: string | null;
  city: string | null;
  device: string | null;
  session: string | null;
};

export type LiveRes = {
  configured: true;
  live: number;
  pages: { path: string; title: string | null; n: number }[];
  events: StreamEvent[];
};

export type PersonRow = {
  id: string;
  distinctId: string;
  email: string | null;
  name: string | null;
  identified: boolean;
  firstSeen: string | null;
  lastSeen: string;
  sessions: number;
  pageviews: number;
  events: number;
  country: string | null;
  city: string | null;
  device: string | null;
  browser: string | null;
  os: string | null;
  referrer: string | null;
  topPages: string[];
};

export type PeopleRes = { configured: true; people: PersonRow[]; days: number };

export type TimelineKind =
  | "pageview"
  | "click"
  | "rage"
  | "read"
  | "quiz"
  | "lesson"
  | "ai"
  | "share"
  | "signin"
  | "search"
  | "play"
  | "error"
  | "form"
  | "event";

export type TimelineEvent = {
  id: string;
  t: string;
  event: string;
  kind: TimelineKind;
  label: string;
  detail: string | null;
  path: string | null;
  session: string | null;
};

export type Recording = {
  id: string;
  start: string;
  end: string | null;
  duration: number;
  active: number;
  clicks: number;
  keys: number;
  errors: number;
  startUrl: string | null;
  personId: string | null;
  who: string;
  identified: boolean;
  ongoing: boolean;
  viewed: boolean;
  pages: string[];
  pageviews: number;
  rage: number;
  dead: number;
  /** SDM / DSA / crossover (see courseFilter.ts) and whether it ran on a staging host */
  course: SessionCourse;
  staging: boolean;
};

export type PersonInfo = {
  id: string;
  distinctId: string | null;
  email: string | null;
  name: string | null;
  identified: boolean;
  createdAt: string | null;
  country: string | null;
  city: string | null;
  device: string | null;
  browser: string | null;
  os: string | null;
  referrer: string | null;
  appUrl: string;
};

export type PersonRes = {
  configured: true;
  person: PersonInfo;
  events: TimelineEvent[];
  recordings: Recording[];
  /** recordings couldn't be listed (e.g. missing session_recording:read scope); the timeline still works */
  recordingsError: { error: string; scope: string | null } | null;
  days: number;
  truncated: boolean;
};

/** Recordings tab order: newest first (default), most active time first, longest total first */
export type RecordingSort = "newest" | "active" | "longest";

export type RecordingsRes = {
  configured: true;
  recordings: Recording[];
  hasNext: boolean;
  /** the ?person= filter as a PostHog person id (a learner's Supabase user id is resolved to their person) */
  person?: string | null;
};

/** A signed-in person with replays in the window (the Recordings tab's learner picker). */
export type RecordingLearner = {
  personId: string;
  email: string;
  name: string | null;
  recordings: number;
  /** seconds, summed over their recordings */
  active: number;
  duration: number;
  last: string;
};

export type RecordingLearnersRes = { configured: true; learners: RecordingLearner[]; days: number; truncated: boolean };

export type EmbedRes = { configured: true; id: string; embedUrl: string | null; appUrl: string; shared: boolean };

export type PathsRes = {
  configured: true;
  days: number;
  sessions: number;
  entries: { path: string; title: string | null; n: number }[];
  exits: { path: string; title: string | null; n: number }[];
  paths: { steps: string[]; n: number }[];
  funnel: { key: string; label: string; n: number }[];
  pages: { path: string; title: string | null; views: number; visitors: number }[];
};

export type PageDetailRes = {
  configured: true;
  path: string;
  title: string | null;
  clicks: { text: string; tag: string | null; n: number; rage: number }[];
  depth: { pct: number; readers: number }[];
  heatmapUrl: string;
  toolbarUrl: string;
  siteUrl: string;
};

/* ───────────────────────────── /admin/live ───────────────────────────── */

export type LiveWindow = "30m" | "24h" | "7d";
export type LiveFilter = "all" | "signed" | "learn" | "recorded";

export type LiveEvent = {
  id: string;
  t: string;
  event: string;
  kind: TimelineKind;
  label: string;
  detail: string | null;
  path: string | null;
};

export type LiveSession = {
  /** $session_id (also the recording id when a replay exists) */
  id: string;
  personId: string | null;
  who: string;
  identified: boolean;
  start: string;
  last: string;
  /** seconds between first and last event */
  duration: number;
  events: number;
  pageviews: number;
  entry: { path: string; title: string | null } | null;
  current: { path: string; title: string | null } | null;
  country: string | null;
  city: string | null;
  device: string | null;
  browser: string | null;
  os: string | null;
  referrer: string | null;
  /** last event < 5 min ago */
  active: boolean;
  recording: LiveRec | null;
  course: SessionCourse;
  staging: boolean;
  /** the replay lookup for this row hasn't answered yet (the split feed loads replays after the list) */
  replayPending?: boolean;
  /** a replay exists but has under MIN_ACTIVE_SECONDS of activity, so it isn't linked */
  idleReplay?: boolean;
  /** latest events, oldest first (capped; `events` is the full count) */
  timeline: LiveEvent[];
};

export type LiveFeedRes = {
  configured: true;
  window: LiveWindow;
  filter: LiveFilter;
  generatedAt: string;
  stats: { online: number; sessionsToday: number; peopleToday: number; eventsHour: number };
  /** events per minute, last 30 minutes (oldest first) */
  perMinute: number[];
  pages: { path: string; title: string | null; n: number }[];
  sessions: LiveSession[];
  /** older sessions exist (pass `before` = last session's `last`) */
  hasMore: boolean;
  /** replay lookup failed (e.g. missing session_recording:read): sessions still show */
  recordingsError: { error: string; scope: string | null } | null;
};

export type LiveRec = { id: string; duration: number; active: number; ongoing: boolean };

/** GET /api/admin/posthog/feed?part=head → the header strip (one query, cached ~30 s across instances). */
export type LiveHeadRes = Pick<LiveFeedRes, "configured" | "generatedAt" | "stats" | "perMinute" | "pages">;

/** GET /api/admin/posthog/feed?part=sessions&window=&filter=&before= → the session list; `recording` is null here (see part=replays). */
export type LiveSessionsRes = Pick<LiveFeedRes, "configured" | "window" | "filter" | "generatedAt" | "sessions" | "hasMore">;

/** GET /api/admin/posthog/feed?part=replays&ids=a,b → which of these sessions have a replay (absent id = none). */
export type LiveReplaysRes = {
  configured: true;
  generatedAt: string;
  recordings: Record<string, LiveRec>;
  /** lookup failed: rows show without replays */
  error: { error: string; scope: string | null } | null;
};

/** GET /api/admin/posthog/recordings/snapshots?id= → blob sources for our own player. */
export type SnapshotSourcesRes = {
  configured: true;
  id: string;
  /** blob_v2 sources in order (key = blob index) */
  sources: { key: number; start: string | null; end: string | null }[];
  start: string | null;
  end: string | null;
  /** blobs per chunk request (`from`..`to` inclusive, server-capped) */
  chunk: number;
};

/* ───────────────────────────── offline reading (/admin Overview card) ───────────────────────────── */

export type OfflinePerson = {
  personId: string;
  who: string;
  identified: boolean;
  lastAt: string;
  opens: number;
  reads: number;
  saves: number;
  mode: string | null;
  device: string | null;
  country: string | null;
};

export type OfflineRes = {
  configured: true;
  days: number;
  /** people with at least one successful save: last 7 days / 30 days / all time */
  savers: { d7: number; d30: number; all: number; bytesAll: number };
  /** person properties right now: people whose browser keeps something saved, and how much */
  stored: { people: number; bytes: number } | null;
  totals: { saves: number; bytes: number; updates: number; removes: number; opens: number; reads: number; offlinePeople: number; installs: number };
  byScope: { scope: string; saves: number; people: number; bytes: number }[];
  topArticles: { slug: string; week: string | null; kind: string | null; title: string | null; people: number; saves: number }[];
  topWorlds: { group: string; title: string | null; people: number; saves: number }[];
  installs: { platform: string; via: string; people: number }[];
  prompts: { outcome: string; n: number }[];
  modes: { mode: string; people: number }[];
  series: { t: string; opens: number; reads: number; saves: number }[];
  recent: OfflinePerson[];
  /** sections that failed (the rest still render) */
  errors: Record<string, string>;
};
