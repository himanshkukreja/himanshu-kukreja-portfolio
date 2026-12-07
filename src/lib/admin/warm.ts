import "server-only";
import { adminKv, kvGetJson } from "@/lib/admin/kv";
import { WARM_KEY, warmerFor, type WarmMode, type WarmRegistry, type WarmResult } from "@/lib/admin/sharedCache";
// the modules whose caches the admin opens first: importing them registers their warm-ups (sharedCache opts.warm)
import "@/lib/admin/learners/compute";
import "@/lib/admin/learners/courseStats";
import "@/lib/admin/traffic/query";
import "@/lib/admin/gaps/report";
import "@/lib/admin/lectures";
import "@/lib/analytics/journeysServer";
import "@/lib/analytics/liveServer";
import "@/lib/analytics/offlineServer";

/**
 * Admin warm-up, run by the Worker's 10-minute cron (cloudflare/worker.ts → GET /api/cron/admin-warm): keeps the shared
 * cache entries the admin opens first (learners list + summary, traffic cards, course, lectures, gaps, PostHog feed /
 * people / offline / recordings: the views sharedCache noted in the warm registry, with the arguments the admin used)
 * from expiring, so a page opened after a quiet spell is served from KV at once instead of a 5-30 s cold build.
 *
 * Cheap by design:
 * - nothing at all when no admin used the dashboards for WARM_IDLE_MS (one KV read);
 * - only entries near expiry are rebuilt (sharedCache warmAfterS: 20 min before maxAge while the admin is active,
 *   every 6 h while idle), one at a time (PostHog allows 3 concurrent queries per project; the isolate's memory holds
 *   one build), at most MAX_REFRESH per run and none started after BUDGET_MS.
 */
const WARM_IDLE_MS = 24 * 3600_000;
const ACTIVE_MS = 2 * 3600_000;
const MAX_REFRESH = 8;
const BUDGET_MS = 20_000;

export type WarmReport = {
  skipped?: "no-kv" | "never-used" | "idle";
  mode?: WarmMode;
  lastUse?: string;
  entries: { name: string; args: unknown[]; result: WarmResult | "unknown" | "error" | "budget"; ms?: number; error?: string }[];
};

export async function warmAdmin(now = Date.now()): Promise<WarmReport> {
  if (!adminKv()) return { skipped: "no-kv", entries: [] };
  const reg = (await kvGetJson<WarmRegistry>(WARM_KEY).catch(() => null))?.value;
  if (!reg || typeof reg.at !== "number") return { skipped: "never-used", entries: [] };
  const lastUse = new Date(reg.at).toISOString();
  if (now - reg.at > WARM_IDLE_MS) return { skipped: "idle", lastUse, entries: [] };
  const mode: WarmMode = now - reg.at < ACTIVE_MS ? "active" : "idle";
  // most recently used first: those are the views the admin opens first
  const list = Object.values(reg.entries ?? {})
    .filter((e) => e && typeof e.name === "string" && Array.isArray(e.args) && now - e.last < WARM_IDLE_MS)
    .sort((a, b) => b.last - a.last);
  const out: WarmReport = { mode, lastUse, entries: [] };
  let refreshed = 0;
  for (const e of list) {
    const warm = warmerFor(e.name);
    if (!warm) {
      out.entries.push({ name: e.name, args: e.args, result: "unknown" });
      continue;
    }
    if (refreshed >= MAX_REFRESH || Date.now() - now > BUDGET_MS) {
      out.entries.push({ name: e.name, args: e.args, result: "budget" });
      continue;
    }
    const t0 = Date.now();
    try {
      const result = await warm(mode, e.args);
      if (result === "refreshed" || result === "unkept") refreshed++;
      out.entries.push({ name: e.name, args: e.args, result, ms: Date.now() - t0 });
    } catch (err) {
      refreshed++;
      out.entries.push({ name: e.name, args: e.args, result: "error", ms: Date.now() - t0, error: err instanceof Error ? err.message.slice(0, 200) : String(err) });
    }
  }
  return out;
}
