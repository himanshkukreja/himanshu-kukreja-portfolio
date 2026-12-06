import { NextResponse, type NextRequest } from "next/server";
import { requireAdmin } from "@/lib/admin/auth";
import { clampDays, notConfigured, phErrorResponse } from "@/lib/analytics/posthogServer";
import { parseCourse } from "@/lib/analytics/courseFilter";
import { parseRecordingSort } from "@/lib/analytics/recordingFilter";
import { getRecordings } from "@/lib/analytics/journeysServer";

export const dynamic = "force-dynamic";

/**
 * GET ?person=<PostHog person UUID | distinct id, e.g. a learner's Supabase user id>&path=/…&days=7|30|90&offset=0&course=all|dsa|sdm|sdm-dsa
 * &staging=1 (include staging hosts; left out by default)&order=newest|active|longest → session recordings (50 per page, newest first
 * unless ordered by active time or total length).
 */
export async function GET(request: NextRequest) {
  const admin = await requireAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const nc = notConfigured();
  if (nc) return nc;
  const sp = request.nextUrl.searchParams;
  const offset = Math.max(0, Math.min(5000, Number(sp.get("offset")) || 0));
  try {
    return NextResponse.json(
      await getRecordings({
        person: sp.get("person")?.trim().slice(0, 200) || null,
        path: sp.get("path"),
        days: clampDays(sp.get("days"), 30),
        offset,
        limit: 50,
        includeIdle: sp.get("idle") === "1",
        course: parseCourse(sp.get("course")),
        includeStaging: sp.get("staging") === "1",
        sort: parseRecordingSort(sp.get("order")),
      })
    );
  } catch (e) {
    return phErrorResponse(e);
  }
}
