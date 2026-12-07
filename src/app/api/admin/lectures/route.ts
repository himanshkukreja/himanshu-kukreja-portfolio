import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/admin/auth";
import { getLecturesReport } from "@/lib/admin/lectures";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * GET /api/admin/lectures?days=30 → video lecture watching across every viewer (lib/admin/lectures.ts), from the
 * shared cache.
 */
export async function GET(request: Request) {
  const admin = await requireAdmin(request);
  if (admin instanceof NextResponse) return admin;
  const days = Math.min(180, Math.max(1, Number(new URL(request.url).searchParams.get("days")) || 30));
  try {
    return NextResponse.json(await getLecturesReport(days));
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Failed" }, { status: 500 });
  }
}
