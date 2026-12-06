import "server-only";
/**
 * The course chat's real dependencies: the smart-search engine and its publishing gate, the course map and
 * content (through the same cached GitHub / SDM_LOCAL_DIR layer the pages use), the question bank, and the
 * signed-in learner's own progress, saved paths and memory, always loaded by the verified user id.
 */
import { supabase } from "@/lib/supabase";
import { getLearningResource } from "@/lib/github";
import { getStorySource } from "@/lib/stories";
import { COURSE_ID, getCourseMap } from "@/lib/learn/course";
import { getQuestDrills } from "@/lib/learn/drills/load";
import { getWeekQuestions } from "@/lib/learn/arena/bank";
import { listSavedPaths, type SavedPath } from "@/lib/learn/saved-paths";
import { getSearch, liveCheck } from "@/lib/search/smart/server";
import type { CourseMap } from "@/lib/learn/types";
import type { BankItem, ChatDeps, DesignCtx } from "./tools";
import { getMockInterview } from "@/lib/learn/mock/page-data";
import { canvasPrompts, FREE_RE, getDesign, myDesigns, promptBrief } from "@/lib/learn/canvas";
import { sketchSummary } from "@/lib/learn/mock/sketch";
import type { PageContext } from "./text";
import { buildSnapshot, dsaDigest, type DsaDigest, type ProgressRaw, type ProgressSnapshot } from "./progress-model";
import { cleanMemory, emptyMemory, type ChatMemory } from "./memory-model";
import { dueReviewsFor, planFor } from "./reviewSeams";
import { learnerFirstName } from "@/lib/ai/answerStyle";
import { readMyNotes, tutorNotesOn } from "@/lib/learner/notes-reader";

const isMissing = (e: { code?: string; message?: string } | null) => !!e && (["42P01", "42703", "PGRST204", "PGRST205"].includes(e.code || "") || /does not exist|could not find the/i.test(e.message || ""));

/** One learner's raw progress and saved paths, kept a minute per instance (a chat sends a few messages a minute). */
type Raw = { raw: ProgressRaw; flags: Record<string, unknown>; name: string | null };
// Workers: a request must never await a promise another request created (it fails once that request ends): settled
// values only, so concurrent misses each read; a read that started before a forget isn't kept.
const cache = new Map<string, { at: number; v: Raw }>();
let forgets = 0;
async function loadRaw(userId: string): Promise<Raw> {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < 60_000) return hit.v;
  const seen = forgets;
  const v = await (async () => {
    // DSA Mastery's record beside the rest (it reads its own game_done; a late or failed read leaves it out)
    const dsaP = within(dsaRecord(userId), DSA_WAIT_MS, null, "dsa record");
    // the outcome log (graded results), named from the course content; memory off: none
    const outcomesP = within(outcomeLines(userId), OUTCOMES_WAIT_MS, null, "outcome log");
    const [profile, rows, trials, cards] = await Promise.all([
      supabase.from("user_profiles").select("*").eq("id", userId).maybeSingle(),
      supabase.from("learning_progress").select("*").eq("user_id", userId).eq("course_id", COURSE_ID).limit(2000),
      supabase.from("trial_attempts").select("week, part, score, total, passed").eq("user_id", userId).eq("course_id", COURSE_ID).limit(1000),
      supabase.from("review_cards").select("front, week, lesson_slug, box, last_grade, due_at").eq("user_id", userId).eq("course_id", COURSE_ID).limit(500),
    ]);
    const prof = (profile.data ?? null) as (ProgressRaw["profile"] & { game_flags?: Record<string, unknown> | null; full_name?: string | null }) | null;
    const flags = (prof?.game_flags && typeof prof.game_flags === "object" ? prof.game_flags : {}) as Record<string, unknown>;
    const [dsa, outcomes] = await Promise.all([dsaP, outcomesP]);
    return {
      raw: {
        profile: prof ? { xp: prof.xp, game_done: prof.game_done, current_streak: prof.current_streak } : null,
        rows: (rows.data ?? []) as ProgressRaw["rows"],
        trials: trials.error ? [] : ((trials.data ?? []) as ProgressRaw["trials"]),
        cards: cards.error ? [] : ((cards.data ?? []) as ProgressRaw["cards"]),
        flags,
        dsa,
        outcomes,
      },
      flags,
      // the tutor may call them by their first name (only a clean one: letters, no email-like profile name)
      name: learnerFirstName(prof?.full_name),
    };
  })();
  if (seen !== forgets) return v;
  cache.set(userId, { at: Date.now(), v });
  if (cache.size > 500) cache.delete(cache.keys().next().value as string);
  return v;
}

/**
 * The learner's DSA Mastery record for the chat, from the one learner model (lib/learner: the same cached rows and
 * profile the DSA tutors read), digested for the course chat (practice-model.ts dsaDigest). It is progress, so it is
 * read whether or not memory is on (the course chat's own progress is too). null: nothing recorded.
 * (Imported when used: lib/learner/brief.ts reads this module's loadMemory.)
 */
async function dsaRecord(userId: string): Promise<DsaDigest | null> {
  const [{ dsaRows, dsaIndex }, { buildDsaProfile }] = await Promise.all([import("@/lib/learner/brief"), import("@/lib/learner/dsa-profile")]);
  const [raw, ix] = await Promise.all([dsaRows(userId), dsaIndex()]);
  const profile = buildDsaProfile(raw, ix, null);
  if (!profile.attempted && !profile.lessonsDone) return null;
  return dsaDigest(raw, ix, profile);
}

/**
 * The learner's graded results from the outcome log (lib/learner: explain-backs with the key points missed, mock
 * scorecards, labs, war rooms, papers, quick checks in the chat), as named lines. Only while memory is on (the log is
 * the learner model's; paused means no brief). null: off, or nothing recorded.
 */
async function outcomeLines(userId: string): Promise<string[] | null> {
  const m = await loadMemory(userId);
  if (!m.available || m.paused) return null;
  const [{ loadOutcomes }, { namerFor }, { outcomeDigest }] = await Promise.all([import("@/lib/learner/events"), import("@/lib/learner/feature-brief"), import("@/lib/learner/feature-brief-model")]);
  const events = await loadOutcomes(userId);
  if (!events.some((e) => e.kind !== "dsa_submit")) return null;
  return outcomeDigest(events, await namerFor(events), 10);
}

/** After a save, the next message should see it. */
export const forgetProgress = (userId: string) => {
  forgets++;
  return cache.delete(userId);
};

/**
 * How long a message waits for each thing it loads before going on without it (a cold server builds them on first use;
 * they keep loading in the background, so the next message has them). The course search can't be done without:
 * past ENGINE_WAIT_MS the message ends at once with "still loading, ask again" (ChatWarmingError) instead of using up
 * the whole deadline before the model is ever called.
 */
export const ENGINE_WAIT_MS = 20_000;
const MAP_WAIT_MS = 8_000;
const CONTROLS_WAIT_MS = 5_000;
export const MEMORY_WAIT_MS = 5_000;
const DSA_WAIT_MS = 3_000;
// the outcome log reads memory, the events and the concept names (the explain catalogue on a cold server): 3 s dropped it
// on a cold staging Worker, so the chat said "no explain-back result" while one was stored (12 Nov 2026)
const OUTCOMES_WAIT_MS = 7_000;
const BANK_WAIT_MS = 8_000;

/** The course search index isn't ready yet on this (cold) server. */
export class ChatWarmingError extends Error {
  constructor() {
    super("course search still loading");
    this.name = "ChatWarmingError";
  }
}

/** `p`'s value, or `fallback` when it fails or takes longer than `ms` (`p` itself carries on). */
export function within<T>(p: Promise<T>, ms: number, fallback: T | (() => T), what: string): Promise<T> {
  const value = () => (typeof fallback === "function" ? (fallback as () => T)() : fallback);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`[chat] ${what} not ready after ${ms} ms: going on without it`);
      resolve(value());
    }, ms);
  });
  return Promise.race([p.catch(() => value()), late]).finally(() => clearTimeout(timer));
}

export async function makeDeps(a: { origin: string; userId: string | null; page: PageContext | null; devName?: string | null; recordQuiz?: ChatDeps["recordQuiz"] }): Promise<{ deps: ChatDeps; map: CourseMap | null }> {
  const warming = Symbol("warming");
  const search = getSearch(a.origin);
  const allLive = () => Object.assign(() => true, { blocked: [] as string[] });
  const [ready, live, map] = await Promise.all([
    // the engine is ready once it answers (a cold server or search Worker builds it on first use)
    within<string | typeof warming>(search.built, ENGINE_WAIT_MS, warming, "course search"),
    // a read failure must never hide content (lib/learn/controls.ts): late controls = everything live, as on an error
    within(liveCheck(), CONTROLS_WAIT_MS, allLive, "publishing controls"),
    within(getCourseMap().catch(() => null), MAP_WAIT_MS, null, "course map"),
  ]);
  if (ready === warming) throw new ChatWarmingError();
  const deps: ChatDeps = {
    search,
    live,
    courseMap: async () => map,
    lessonMarkdown: async (week, slug) => (await getLearningResource(week, slug).catch(() => null))?.content ?? null,
    storyBody: async (slug) => (await getStorySource(slug).catch(() => null))?.body ?? null,
    drills: (slug) => getQuestDrills(slug, []),
    // one week at a time (never the whole course's bank on a cold server), and never more than BANK_WAIT_MS:
    // without it the practice tools still offer the lesson's checkpoints and drills
    questionBank: (week) => within(getWeekQuestions(week) as Promise<BankItem[]>, BANK_WAIT_MS, [] as BankItem[], `question bank (${week})`),
    progress: async (): Promise<ProgressSnapshot | null> => {
      if (!a.userId || !map) return null;
      return buildSnapshot((await loadRaw(a.userId)).raw, map);
    },
    savedPaths: async (): Promise<SavedPath[] | null> => {
      if (!a.userId) return null;
      return listSavedPaths((await loadRaw(a.userId)).flags);
    },
    page: a.page,
    mock: (slug) => getMockInterview(slug),
    design: async (key) => (a.userId ? latestDesign(a.userId, key) : null),
    // "Let the tutor read my notes" (opt-in, default off): the tool is offered only when on, and every read re-checks the switch fresh
    notesOn: !!a.userId && (await tutorNotesOn(a.userId).catch(() => false)),
    myNotes: async (week, slug) => (a.userId ? readMyNotes(a.userId, week, slug) : null),
    // seams for lib/learn/review-due.ts and lib/learn/study-plan.ts (helper B): wired in reviewSeams.ts
    dueReviews: async (waitMs) => (!a.userId ? null : waitMs ? within(dueReviewsFor(a.userId), waitMs, null, "due reviews") : dueReviewsFor(a.userId)),
    studyPlan: async (p) => planFor(p),
    learnerName: async () => (a.devName !== undefined ? a.devName : a.userId ? (await loadRaw(a.userId)).name : null),
    ...(a.recordQuiz ? { recordQuiz: a.recordQuiz } : {}),
  };
  return { deps, map };
}

/**
 * The chat is open (its GET, made when the panel or the chat page mounts): build what its first message needs while
 * the learner types, so that message doesn't wait for a cold server. The course search index (seconds on a cold
 * instance), the publishing controls, the course map, the learner's progress and their due reviews. Each one is the
 * same cached promise the message itself awaits; a failure here only means the message builds it again.
 * (AI audit 12 Nov 2026: first answers took 26-45 s; the time was the search build and the due reviews.)
 */
export function prewarmChat(a: { origin: string; userId: string | null }): Promise<unknown> {
  return Promise.allSettled([
    getSearch(a.origin).built,
    liveCheck(),
    getCourseMap(),
    ...(a.userId ? [loadRaw(a.userId), dueReviewsFor(a.userId), loadMemory(a.userId)] : []),
  ]);
}

/** The learner's design on the canvas, as /api/learn/ai/canvas-review reads it: this key, else their latest. */
async function latestDesign(userId: string, key?: string): Promise<DesignCtx | null> {
  const k = key ?? (await myDesigns(userId).catch(() => []))[0]?.prompt_key;
  if (!k) return null;
  const d = await getDesign(userId, k).catch(() => null);
  if (!d) return null;
  let brief = d.brief || d.title || "The learner's own system; infer the requirements from the drawing and notes.";
  let title = d.title || "My own design";
  if (!FREE_RE.test(k)) {
    const p = (await canvasPrompts().catch(() => [])).find((x) => x.key === k);
    if (p) {
      title = p.title;
      brief = await promptBrief(p).catch(() => brief);
    }
  }
  return { key: k, title, brief, drawing: sketchSummary(d.scene), notes: d.notes || "", updatedAt: d.updated_at };
}

/* ------------------------------------------------------------------ memory (table chat_memory) */

export type MemoryState = { available: boolean; paused: boolean; memory: ChatMemory };

/** The learner's memory row. `available: false` until the chat_memory migration is applied (the chat runs without memory). */
export async function loadMemory(userId: string): Promise<MemoryState> {
  const { data, error } = await supabase.from("chat_memory").select("memory, paused").eq("user_id", userId).maybeSingle();
  // a missing table (migration not applied yet) or any read error: the chat runs without memory
  if (error) return { available: false, paused: false, memory: emptyMemory() };
  const row = data as { memory: unknown; paused: boolean } | null;
  return { available: true, paused: !!row?.paused, memory: cleanMemory(row?.memory) };
}

export async function saveMemory(userId: string, memory: ChatMemory): Promise<boolean> {
  const { error } = await supabase.from("chat_memory").upsert({ user_id: userId, memory, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
  if (error && !isMissing(error)) console.error("[chat] memory save failed", error.message);
  return !error;
}

export async function clearMemory(userId: string): Promise<boolean> {
  const { error } = await supabase.from("chat_memory").delete().eq("user_id", userId);
  return !error;
}

export async function setMemoryPaused(userId: string, paused: boolean): Promise<boolean> {
  const { error } = await supabase.from("chat_memory").upsert({ user_id: userId, paused, ...(paused ? { memory: {} } : {}), updated_at: new Date().toISOString() }, { onConflict: "user_id" });
  return !error;
}
