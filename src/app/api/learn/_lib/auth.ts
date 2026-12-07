import { NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";

/**
 * User-scoped gate for /api/learn/*. The browser keeps the Supabase session in localStorage and
 * sends its access token as `Authorization: Bearer <jwt>` (see components/learn/progress/userFetch).
 * The user id always comes from the verified token, never from the request body.
 */
export type Learner = { id: string; email: string | null };

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Who sent this request.
 *
 * Reads (GET/HEAD/OPTIONS) verify the access token locally: Supabase `getClaims()` checks the signature against the
 * project's published signing key (JWKS, cached inside supabase-js) and the expiry with no Auth round trip (the Auth
 * server is in Singapore, ~300 ms); a token signed with the legacy shared secret falls back to `getUser()` inside
 * getClaims. Writes (POST/PUT/PATCH/DELETE) always ask Supabase Auth (`getUser`), so a signed-out or deleted
 * session can't change anything. Pass `{ strict: true }` to force the Auth check on a read that must honour revocation.
 */
export async function getLearner(request: Request, opts?: { strict?: boolean }): Promise<Learner | null> {
  const header = request.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return null;
  try {
    if (!opts?.strict && READS.has((request.method || "GET").toUpperCase())) {
      const { data, error } = await supabase.auth.getClaims(token);
      const c = data?.claims as { sub?: string; email?: string; role?: string } | undefined;
      if (error || !c?.sub || c.role !== "authenticated") return null;
      return { id: c.sub, email: c.email ?? null };
    }
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) return null;
    return { id: data.user.id, email: data.user.email ?? null };
  } catch {
    return null;
  }
}

/** `const me = await requireLearner(req); if (me instanceof NextResponse) return me;` */
export async function requireLearner(request: Request): Promise<Learner | NextResponse> {
  const me = await getLearner(request);
  if (!me) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  return me;
}

export const noStore = { "Cache-Control": "no-store" };

type PgError = { code?: string; message?: string; details?: string | null } | null;

/** Missing table/column: the level-up migration isn't applied yet. */
export function isMissing(error: PgError): boolean {
  if (!error) return false;
  if (["42P01", "42703", "PGRST204", "PGRST205"].includes(error.code || "")) return true;
  return /does not exist|could not find the/i.test(`${error.message ?? ""} ${error.details ?? ""}`);
}
