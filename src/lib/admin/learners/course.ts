import "server-only";
import { COURSE_ID, getCourseMap } from "@/lib/learn/course";
import { getLearningResource } from "@/lib/github";
import { parseMCQMarkdown } from "@/lib/mcq-parser";
import { lessonStages } from "@/lib/course/render";
import type { LessonKind } from "@/lib/course/types";
import type { CourseLesson, CourseMap } from "@/lib/learn/types";
import { RENDER_VERSION } from "@/generated/render-version";
import { background } from "@/lib/platform";
import { contentManifest } from "@/lib/content-r2";
import { adminKv, kvGetJson, kvPutJson } from "@/lib/admin/kv";

/**
 * Course structure for admin analytics: every lesson in reading order with titles, plus MCQ answer
 * keys and lesson stage lists. Built from the same course map the Learn hub renders (cached there
 * for a minute) and memoised here for 5 minutes.
 */
export { COURSE_ID };

export type LessonRef = {
  week: string;
  slug: string;
  title: string;
  code: string;
  tag: string;
  label: string;
  kind: CourseLesson["kind"];
  href: string;
  minutes: number;
  /** reading order across the whole course (plan = -1) */
  order: number;
  /** week lessons + bosses (what course progress % counts) */
  core: boolean;
  weekCode: string;
  weekTitle: string;
};

export type CourseIndex = {
  map: CourseMap;
  ordered: LessonRef[];
  byKey: Map<string, LessonRef>;
  weeks: { key: string; code: string; title: string; nodes: LessonRef[] }[];
  coreTotal: number;
};

const TTL = 5 * 60_000;
// Workers: a request must never await a promise another request created (it fails once that request ends), so only
// settled values are shared across requests; concurrent misses each compute.
let indexCache: { at: number; value: CourseIndex } | null = null;

async function build(): Promise<CourseIndex> {
  const map = await getCourseMap(COURSE_ID);
  if (!map) throw new Error("course map unavailable");
  const ordered: LessonRef[] = [];
  const weeks: CourseIndex["weeks"] = [];
  const push = (l: CourseLesson, core: boolean, weekCode: string, weekTitle: string) => {
    const ref: LessonRef = {
      week: l.week,
      slug: l.slug,
      title: l.title,
      code: l.code,
      tag: l.tag,
      label: l.label,
      kind: l.kind,
      href: l.href,
      minutes: l.minutes,
      order: ordered.length,
      core,
      weekCode,
      weekTitle,
    };
    ordered.push(ref);
    return ref;
  };
  map.weeks.forEach((w) => {
    const nodes = w.lessons.map((l) => push(l, true, w.code, w.title));
    if (w.boss) nodes.push(push(w.boss, true, w.code, w.title));
    weeks.push({ key: w.key, code: w.code, title: w.title, nodes });
  });
  map.sideQuests.forEach((l) => push(l, false, "SQ", "Side quests"));
  const byKey = new Map(ordered.map((r) => [`${r.week}/${r.slug}`, r]));
  if (map.plan) {
    byKey.set(`${map.plan.week}/${map.plan.slug}`, {
      week: map.plan.week,
      slug: map.plan.slug,
      title: map.plan.title,
      code: "PLAN",
      tag: "PLAN",
      label: map.plan.label,
      kind: map.plan.kind,
      href: map.plan.href,
      minutes: map.plan.minutes,
      order: -1,
      core: false,
      weekCode: "PLAN",
      weekTitle: "Plan",
    });
  }
  // trials (MCQ files) so their slugs resolve to a title too
  map.weeks.forEach((w) => {
    if (!w.trial) return;
    byKey.set(`${w.trial.week}/${w.trial.slug}`, {
      week: w.trial.week,
      slug: w.trial.slug,
      title: w.trial.title,
      code: "TRIAL",
      tag: `W${w.code} · TRIAL`,
      label: `Trial · ${w.title}`,
      kind: "day-content",
      href: w.trial.href,
      minutes: 0,
      order: 10_000 + w.num,
      core: false,
      weekCode: w.code,
      weekTitle: w.title,
    });
  });
  return { map, ordered, byKey, weeks, coreTotal: weeks.reduce((a, w) => a + w.nodes.length, 0) };
}

export async function getCourseIndex(): Promise<CourseIndex> {
  if (indexCache && Date.now() - indexCache.at < TTL) return indexCache.value;
  if (indexCache) {
    // stale-while-revalidate: serve the previous index, rebuild in the background (inside this request's lifetime)
    const stale = indexCache.value;
    indexCache = { at: Date.now(), value: stale };
    background(build().then((v) => void (indexCache = { at: Date.now(), value: v })).catch(() => {}));
    return stale;
  }
  const value = await build();
  indexCache = { at: Date.now(), value };
  return value;
}

/** Title for any lesson key, falling back to a readable slug. */
export function lessonTitle(idx: CourseIndex, week: string, slug: string): string {
  return idx.byKey.get(`${week}/${slug}`)?.title || slug.replace(/[-_]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

export function lessonTag(idx: CourseIndex, week: string, slug: string): string {
  const ref = idx.byKey.get(`${week}/${slug}`);
  if (ref) return ref.tag;
  const n = week.match(/week-(\d+)/)?.[1];
  return n ? `W${n.padStart(2, "0")}` : week.toUpperCase();
}

// ------------------------------------------------------------------ MCQ answer keys

export type McqKey = {
  title: string;
  parts: { n: number; title: string; numbers: number[] }[];
  questions: Map<number, { part: number; text: string; correct: string; options: Record<string, string> }>;
};

const mcqCache = new Map<string, { at: number; value: McqKey | null }>();

export async function getMcqKey(week: string, slug: string): Promise<McqKey | null> {
  const k = `${week}/${slug}`;
  const hit = mcqCache.get(k);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  const value = (async () => {
    const data = await getLearningResource(week, slug);
    if (!data) return null;
    const a = parseMCQMarkdown(data.content);
    const questions: McqKey["questions"] = new Map();
    const parts: McqKey["parts"] = [];
    a.sections
      .filter((s) => s.questions.length)
      .forEach((s, i) => {
        parts.push({ n: i + 1, title: s.title.replace(/^Part\s+\d+\s*[:·-]\s*/i, ""), numbers: s.questions.map((q) => q.number) });
        s.questions.forEach((q) =>
          questions.set(q.number, {
            part: i + 1,
            text: q.text.replace(/\*\*/g, "").trim(),
            correct: q.correctAnswer,
            options: Object.fromEntries(q.options.map((o) => [o.label, o.text])),
          })
        );
      });
    return { title: a.title || data.resource.title, parts, questions };
  })().catch(() => null);
  const settled = await value;
  mcqCache.set(k, { at: Date.now(), value: settled });
  return settled;
}

// ------------------------------------------------------------------ stages

export type StageRef = { id: string; label: string; title: string; minutes: number };

const SAFE = /^[A-Za-z0-9._-]{1,120}$/;

/**
 * One lesson's stage list, as the reader's renderer makes it (the list getLessonStages returns), but stages-only: the
 * markdown is parsed and split, the blocks aren't rendered (no code highlighting, no HTML), ~2.4x less CPU.
 * [] for MCQ files and failed reads.
 */
async function renderStages(key: string): Promise<StageRef[]> {
  const [week, slug] = key.split("/");
  if (!SAFE.test(week || "") || !SAFE.test(slug || "")) return [];
  try {
    const data = await getLearningResource(week, slug);
    if (!data || data.resource.type === "mcq") return [];
    const stages = await lessonStages(data.content, { kind: data.resource.type as LessonKind });
    return stages.map((s) => ({ id: s.id, label: s.label, title: s.title, minutes: s.minutes }));
  } catch {
    return [];
  }
}

/** Stage list of a lesson (from the stage-list cache below). */
export async function getStages(week: string, slug: string): Promise<StageRef[]> {
  const k = `${week}/${slug}`;
  return (await getStageLists([k])).get(k) ?? [];
}

/**
 * Stage lists of many lessons at once (learner positions, a lesson's stage drop-off). A lesson's stages change only
 * with its content or the renderer, so on Cloudflare the lists are kept in KV per content commit (R2 manifest sha)
 * and render-pipeline fingerprint (RENDER_VERSION, generated at build from the renderer's sources): a lesson is
 * rendered once per content release or renderer change, not once per cold isolate or deploy. Empty lists (MCQ files,
 * failed reads) are never stored. Elsewhere (next dev, scripts) a per-instance memo for 5 minutes.
 */
const STAGES_TTL_S = 30 * 86_400;
const MEMO_MS = 5 * 60_000;
let stageSlot: { key: string; lists: Record<string, StageRef[]> } | null = null;
const stageMemo = new Map<string, { at: number; list: StageRef[] }>();

const deploymentId = () =>
  (globalThis as unknown as Record<symbol, { env?: { CF_VERSION_METADATA?: { id?: string } } } | undefined>)[Symbol.for("__cloudflare-context__")]?.env?.CF_VERSION_METADATA?.id ?? "";

/** the KV key of the current content + renderer's stage lists, or null outside Cloudflare */
export async function stageListsKey(): Promise<string | null> {
  if (!adminKv()) return null;
  const sha = await contentManifest("sdm").then((m) => m?.sha ?? null, () => null);
  return sha ? `admin:stages:v2:${sha}:${RENDER_VERSION || deploymentId()}` : null;
}

export async function getStageLists(keys: string[]): Promise<Map<string, StageRef[]>> {
  const out = new Map<string, StageRef[]>();
  const want = Array.from(new Set(keys));
  const kvKey = want.length ? await stageListsKey() : null;
  if (!kvKey) {
    await Promise.all(
      want.map(async (k) => {
        const hit = stageMemo.get(k);
        if (hit && Date.now() - hit.at < MEMO_MS) return out.set(k, hit.list);
        const list = await renderStages(k);
        if (stageMemo.size > 500) stageMemo.clear();
        stageMemo.set(k, { at: Date.now(), list });
        out.set(k, list);
      })
    );
    return out;
  }
  if (!stageSlot || stageSlot.key !== kvKey) {
    const stored = await kvGetJson<Record<string, StageRef[]>>(kvKey).catch(() => null);
    stageSlot = { key: kvKey, lists: stored?.value && typeof stored.value === "object" ? stored.value : {} };
  }
  const known = stageSlot.lists;
  const added: Record<string, StageRef[]> = {};
  await Promise.all(
    want.map(async (k) => {
      if (Array.isArray(known[k])) return out.set(k, known[k]);
      const list = await renderStages(k);
      if (list.length) added[k] = list;
      out.set(k, list);
    })
  );
  if (Object.keys(added).length) {
    stageSlot = { key: kvKey, lists: { ...stageSlot.lists, ...added } };
    // merged with what other isolates stored meanwhile
    background(
      kvGetJson<Record<string, StageRef[]>>(kvKey)
        .catch(() => null)
        .then((cur) => kvPutJson(kvKey, { ...(cur?.value ?? {}), ...added }, STAGES_TTL_S))
    );
  }
  return out;
}

/** Which stage a scroll/progress % most likely sits in (stages weighted by reading minutes). */
export function stageAtPct(stages: StageRef[], pct: number): StageRef | null {
  if (!stages.length) return null;
  const total = stages.reduce((a, s) => a + Math.max(1, s.minutes), 0);
  const target = (Math.max(0, Math.min(100, pct)) / 100) * total;
  let acc = 0;
  for (const s of stages) {
    acc += Math.max(1, s.minutes);
    if (target <= acc) return s;
  }
  return stages[stages.length - 1];
}
