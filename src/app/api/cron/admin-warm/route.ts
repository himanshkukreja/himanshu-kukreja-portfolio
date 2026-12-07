import { NextResponse } from "next/server";
import { warmAdmin } from "@/lib/admin/warm";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Admin dashboards' warm-up (lib/admin/warm.ts), every 10 minutes from the Worker's cron (cloudflare/worker.ts). Only the
 * scheduled handler can call it: it puts a one-off token on the isolate's global right before this request (same
 * isolate, never sent over the network); anything else gets a 404.
 */
const TOKEN = Symbol.for("sdm.admin-warm-token");

export async function GET(request: Request) {
  const g = globalThis as unknown as Record<symbol, string | undefined>;
  const want = g[TOKEN];
  const got = request.headers.get("x-admin-warm");
  if (!want || !got || got !== want) return NextResponse.json({ error: "Not found" }, { status: 404 });
  g[TOKEN] = undefined;
  const report = await warmAdmin();
  const done = report.entries.filter((e) => e.result === "refreshed" || e.result === "unkept").map((e) => `${e.name}(${e.ms}ms)`);
  console.log(`admin-warm: ${report.skipped ?? report.mode} · ${report.entries.length} entries · refreshed ${done.length ? done.join(" ") : "none"}`);
  return NextResponse.json(report, { headers: { "Cache-Control": "no-store" } });
}
