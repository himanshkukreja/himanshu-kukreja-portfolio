import "server-only";
/**
 * Server: War stories from the content repo (resources/war-stories/stories/*.md and war-room/*.md; the folder
 * keeps its name: only the case-file URLs moved from /stories to /case-files),
 * through the same GitHub / SDM_LOCAL_DIR layer and course renderer as the lessons. Cached like the
 * course map (tag "course-map"); a missing folder or a broken file means fewer stories, never an error page.
 */
import { unstable_cache } from "next/cache";
import { fetchGitHubContent, fetchMarkdownContent, isContentMissing, ContentFetchError } from "@/lib/github";
import { renderBlockHtml } from "@/lib/course/block-html";
import { COURSE_ID, COURSE_MAP_TAG, getCourseMap } from "@/lib/learn/course";
import type { CourseLesson, CourseMap } from "@/lib/learn/types";
import { parseStory, parseWarRoom } from "./parse";
import type { PlayableShort } from "@/lib/learn/shorts/types";
import { storyHref, warRoomHref, type LessonLink, type Story, type StorySummary, type WarRoom, type WarRoomSummary } from "./types";

const DIR = "resources/war-stories";
const FILE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;

async function list(path: string): Promise<{ name: string; path: string }[]> {
  try {
    const files = await fetchGitHubContent(path);
    return files.filter((f) => f.type === "file" && FILE_RE.test(f.name) && f.name.toLowerCase() !== "readme.md");
  } catch (e) {
    if (isContentMissing(e)) return [];
    throw e; // transient (rate limit, 5xx): never cache an empty list
  }
}

async function read(path: string, name: string): Promise<string | null> {
  try {
    return await fetchMarkdownContent(path);
  } catch (e) {
    if (e instanceof ContentFetchError && !isContentMissing(e)) throw e;
    if (process.env.NODE_ENV !== "production") console.warn(`[war-stories] ${name}: ${(e as Error).message}`);
    return null;
  }
}

/** Course renderer output without the lesson stage wrapper (scripts/listen renders the same). */
const html = renderBlockHtml;

function lessonLink(ref: string | null, map: CourseMap | null): LessonLink | null {
  if (!ref || !map) return null;
  const [week, slug] = ref.split("/");
  const all: CourseLesson[] = [...map.weeks.flatMap((w) => [...w.lessons, ...(w.boss ? [w.boss] : [])]), ...map.sideQuests, ...(map.problems || []), ...(map.lld || [])];
  const l = all.find((x) => x.week === week && x.slug === slug);
  return l ? { title: l.title, href: l.href, code: l.tag } : null;
}

/** A room's fallback topic tag: the course week its lesson is in ("Failure-First Design"), broad enough not to give the answer away. */
function weekTitle(ref: string | null, map: CourseMap | null): string {
  const week = ref?.split("/")[0];
  const t = (week && map?.weeks.find((w) => w.key === week)?.title) || "";
  // a chip, not a heading: "Production Readiness and Operational Excellence" → "Production Readiness"
  return t.length > 30 ? t.split(/\s+(?:and|&)\s+|:\s+/)[0] : t;
}

type Built = { stories: StorySummary[]; storyBySlug: Record<string, Story>; rooms: WarRoomSummary[]; roomBySlug: Record<string, WarRoom> };

async function build(): Promise<Built> {
  const [storyFiles, roomFiles, map] = await Promise.all([list(`${DIR}/stories`), list(`${DIR}/war-room`), getCourseMap(COURSE_ID).catch(() => null)]);

  const stories = (
    await Promise.all(
      storyFiles.map(async (f): Promise<Story | null> => {
        const raw = await read(f.path, f.name);
        if (!raw) return null;
        const { story, errors } = parseStory(raw, f.name);
        if (!story) {
          if (process.env.NODE_ENV !== "production") console.warn(`[war-stories] ${f.name}: ${errors.join("; ")}`);
          return null;
        }
        const { body, lesson, ...s } = story;
        return { ...s, href: storyHref(s.slug), html: await html(body), lesson: lessonLink(lesson, map) };
      }),
    )
  )
    .filter((s): s is Story => !!s)
    .sort((a, b) => a.title.localeCompare(b.title));

  const rooms = (
    await Promise.all(
      roomFiles.map(async (f): Promise<WarRoom | null> => {
        const raw = await read(f.path, f.name);
        if (!raw) return null;
        const { room, errors } = parseWarRoom(raw, f.name);
        if (!room) {
          if (process.env.NODE_ENV !== "production") console.warn(`[war-stories] ${f.name}: ${errors.join("; ")}`);
          return null;
        }
        const { postmortem, real, lesson, topic, ...r } = room;
        return {
          ...r,
          topic: topic || weekTitle(lesson, map),
          href: warRoomHref(r.slug),
          decisions: r.beats.filter((b) => b.kind === "decision").length,
          postmortemHtml: await html(postmortem),
          realHtml: await html(real),
          lesson: lessonLink(lesson, map),
          lessonRef: lesson,
        };
      }),
    )
  )
    .filter((r): r is WarRoom => !!r)
    .sort((a, b) => a.title.localeCompare(b.title));

  return {
    stories: stories.map(({ html: _h, sources: _s, lesson: _l, ...s }) => (void _h, void _s, void _l, s)),
    storyBySlug: Object.fromEntries(stories.map((s) => [s.slug, s])),
    rooms: rooms.map(({ slug, title, sev, topic, difficulty, company, product, starts, minutes, decisions, basedOn, basedOnUrl, href }) => ({ slug, title, sev, topic, difficulty, company, product, starts, minutes, decisions, basedOn, basedOnUrl, href })),
    roomBySlug: Object.fromEntries(rooms.map((r) => [r.slug, r])),
  };
}

const cached = unstable_cache(() => build(), ["war-stories-v2"], { revalidate: 604800, tags: [COURSE_MAP_TAG] });

/**
 * The whole set (every story's and room's HTML: a few MB) is one data-cache entry. On Cloudflare that cache lives in R2
 * with no in-memory layer, so each getStory() fetched and parsed all of it again (the offline catalog's ~150 calls
 * spent ~90 s of CPU, Nov 2026): this instance keeps the parsed set for a minute.
 */
const MEMO_MS = 60_000;
// Workers: a request must never await a promise another request created (it fails once that request ends): the settled data only.
const gw = globalThis as typeof globalThis & { __sdWarData?: { at: number; v: Built } };

async function data(): Promise<Built> {
  // local content (SDM_LOCAL_DIR) is read fresh in development so edits show up on reload
  if (process.env.SDM_LOCAL_DIR && process.env.NODE_ENV !== "production") return build().catch(fail);
  const hit = gw.__sdWarData;
  if (hit && Date.now() - hit.at < MEMO_MS) return hit.v;
  let v: Built;
  try {
    v = await cached();
  } catch (e) {
    return fail(e);
  }
  gw.__sdWarData = { at: Date.now(), v };
  return v;
}

function fail(e: unknown): Built {
  console.error("[war-stories] failed to load", e);
  // never remembered: the next call tries again
  gw.__sdWarData = undefined;
  return { stories: [], storyBySlug: {}, rooms: [], roomBySlug: {} };
}

/** Every story and room in full, in one read (the offline catalog measures them all). */
export async function getAllWar(): Promise<{ storyBySlug: Record<string, Story>; roomBySlug: Record<string, WarRoom> }> {
  const d = await data();
  return { storyBySlug: d.storyBySlug, roomBySlug: d.roomBySlug };
}

export async function getWarStories(): Promise<{ stories: StorySummary[]; rooms: WarRoomSummary[] }> {
  const d = await data();
  return { stories: d.stories, rooms: d.rooms };
}

export async function getStory(slug: string): Promise<Story | null> {
  if (!/^[a-z0-9-]{1,100}$/.test(slug)) return null;
  return (await data()).storyBySlug[slug] ?? null;
}

export async function getWarRoom(slug: string): Promise<WarRoom | null> {
  if (!/^[a-z0-9-]{1,100}$/.test(slug)) return null;
  return (await data()).roomBySlug[slug] ?? null;
}

/** A war story's letterboxed short (the first version: the 16:9 video in a 9:16 frame), until its native
 * portrait short replaces it. resources/war-stories/shorts.json lists them; files at
 * lectures/war-stories--<slug>/short.mp4 and .jpg on the lecture media host. */
export async function getShorts(): Promise<PlayableShort[]> {
  const base = (process.env.NEXT_PUBLIC_LECTURE_MEDIA || "").replace(/\/$/, "");
  if (!/^https?:\/\//.test(base)) return [];
  let list: { slug: string; dur: number; v: string }[] = [];
  try {
    list = JSON.parse(await fetchMarkdownContent(`${DIR}/shorts.json`));
  } catch {
    return [];
  }
  const d = await data();
  return list.flatMap((x) => {
    const st = d.storyBySlug[x.slug];
    if (!st) return [];
    const lecture = `war-stories--${x.slug}`;
    return [
      {
        id: lecture,
        title: st.title,
        label: ["War story", st.company, st.when].filter(Boolean).join(" · "),
        category: "stories" as const,
        topics: ["incidents"],
        lecture,
        full: `/lectures/${lecture}`,
        article: st.href,
        src: `${base}/${lecture}/short.mp4?v=${x.v}`,
        poster: `${base}/${lecture}/short.jpg?v=${x.v}`,
        seconds: x.dur,
      },
    ];
  });
}
