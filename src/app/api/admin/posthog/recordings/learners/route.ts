import { NextResponse, type NextRequest } from "next/server";
import { requireAdmin } from "@/lib/admin/auth";
import { clampDays, notConfigured, phErrorResponse } from "@/lib/analytics/posthogServer";
import { getRecordingLearners } from "@/lib/analytics/journeysServer";

export const dynamic = "force-dynamic";

/** GET ?days=1|7|30|90 → signed-in people with replays in the window (recording count, active time), latest first. */
export async function GET(request: NextRequest) {
  const admin = await requireAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const nc = notConfigured();
  if (nc) return nc;
  try {
    return NextResponse.json(await getRecordingLearners(clampDays(request.nextUrl.searchParams.get("days"), 30)));
  } catch (e) {
    return phErrorResponse(e);
  }
}
