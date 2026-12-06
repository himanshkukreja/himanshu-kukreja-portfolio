import "server-only";
import { createHash, createHmac } from "crypto";
import { request as httpRequest } from "http";
import { request } from "https";

/**
 * Course content from Cloudflare R2: the content repo's resources/ folder, synced on every push by
 * the content repo's GitHub Action (.github/workflows/sync-r2.yml) to
 *   <bucket>/<branch>/files/resources/...   one object per file
 *   <bucket>/<branch>/manifest.json         { sha, dirs: { "resources/x": ["a.md", "b/"] } }
 *
 * Why: one small read per file instead of GitHub's API (no 5,000/h limit, no token on the server) and
 * no whole-repo snapshot in memory (Workers allow 128 MB per isolate; the repo is ~35 MB).
 * Works on any host: S3 API + SigV4 over node:https. Not fetch: Next patches fetch, and an uncached
 * fetch while a page renders would turn that ISR page dynamic (same reason as content-snapshot.ts).
 *
 * Configured by SDM_R2_ACCOUNT_ID, SDM_R2_BUCKET, SDM_R2_ACCESS_KEY_ID, SDM_R2_SECRET_ACCESS_KEY
 * (a read-only R2 token is enough). Unset → callers fall back to the snapshot / GitHub API.
 * SDM_R2_ENDPOINT (e.g. http://127.0.0.1:9100) overrides the R2 host, for local tests against a stand-in.
 * On Cloudflare the Worker's R2 binding SDM_CONTENT (wrangler.jsonc) is used instead: same bucket, no
 * signing, no public network hop.
 *
 * Source-aware (DSA Mastery plan §14.2): the same bucket also holds the dsa-mastery repo under a `dsa/` prefix,
 *   <bucket>/dsa/<branch>/files/{resources,generated}/...   and   <bucket>/dsa/<branch>/manifest.json
 * read with readContent("dsa", path) / listContent("dsa", path). The System Design Mastery keys are unchanged
 * (r2Read / r2List with the bare branch), and each prefix keeps its own manifest cache.
 */

/** `bundle`: the manifest's optional bundle entry, as written (DSA Mastery: src/lib/dsa/bundle.ts checks it). */
type Manifest = { sha: string; dirs: Map<string, string[]>; bundle: unknown; checkedAt: number; etag: string | null };
// Workers: a request must never await a promise another request created (it fails once that request ends): a check in progress is not shared; concurrent misses each check.
type ManifestSlot = { manifest: Manifest | null; failedAt: number };

const CHECK_MS = 60_000;
/** One slot per key prefix: "<branch>" for System Design Mastery, "dsa/<branch>" for DSA Mastery. */
const slots = new Map<string, ManifestSlot>();
const slotOf = (prefix: string): ManifestSlot => {
  let s = slots.get(prefix);
  if (!s) slots.set(prefix, (s = { manifest: null, failedAt: 0 }));
  return s;
};

/** Which repo a read is for: the course repo (system-design-mastery) or the DSA content repo (dsa-mastery). */
export type ContentSource = "sdm" | "dsa";

/** The object-key prefix of a source's branch: SDM keys start at the branch, DSA keys under dsa/. */
export const contentPrefix = (source: ContentSource, branch: string) => (source === "dsa" ? `dsa/${branch}` : branch);

const defaultBranch = (source: ContentSource) => (source === "dsa" ? process.env.DSA_BRANCH || "main" : process.env.SDM_BRANCH || "main");

const cfg = () => {
  const e = process.env;
  if (!e.SDM_R2_ACCOUNT_ID || !e.SDM_R2_BUCKET || !e.SDM_R2_ACCESS_KEY_ID || !e.SDM_R2_SECRET_ACCESS_KEY) return null;
  const endpoint = new URL(e.SDM_R2_ENDPOINT || `https://${e.SDM_R2_ACCOUNT_ID}.r2.cloudflarestorage.com`);
  return { host: endpoint.host, hostname: endpoint.hostname, port: endpoint.port, secure: endpoint.protocol === "https:", bucket: e.SDM_R2_BUCKET, key: e.SDM_R2_ACCESS_KEY_ID, secret: e.SDM_R2_SECRET_ACCESS_KEY };
};

type R2ObjectLike = { httpEtag: string; arrayBuffer?: () => Promise<ArrayBuffer>; text?: () => Promise<string> };
type R2BucketLike = {
  get(key: string, opts?: { onlyIf?: { etagDoesNotMatch: string } }): Promise<R2ObjectLike | null>;
  put?(key: string, body: string, opts?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
};

/** The Worker's R2 binding, when running on Cloudflare (OpenNext keeps the request's env on this symbol). */
function binding(): R2BucketLike | null {
  const ctx = (globalThis as Record<symbol, { env?: Record<string, unknown> } | undefined>)[Symbol.for("__cloudflare-context__")];
  const b = ctx?.env?.SDM_CONTENT as R2BucketLike | undefined;
  return b && typeof b.get === "function" ? b : null;
}

export const r2ContentConfigured = () => (binding() !== null || cfg() !== null) && process.env.SDM_R2 !== "off";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const hmac = (k: Buffer | string, s: string) => createHmac("sha256", k).update(s).digest();
const enc = (p: string) => p.split("/").map((s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())).join("/");

/**
 * At most 6 R2 requests in flight per instance: Workers allow 6 open connections per request and queue
 * the rest, so a page that reads 200+ files at once (the lecture list) would otherwise time out while
 * queued. The timeout below only covers a request that is actually running.
 */
const MAX_IN_FLIGHT = 6;
let inFlight = 0;
const waiting: (() => void)[] = [];
async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (inFlight >= MAX_IN_FLIGHT) await new Promise<void>((r) => waiting.push(r));
  inFlight++;
  try {
    return await fn();
  } finally {
    inFlight--;
    waiting.shift()?.();
  }
}

/** A signed S3 GET (SigV4, region "auto"). 404 → null. */
function get(key: string, extra: Record<string, string> = {}): Promise<{ status: number; etag: string | null; body: Buffer } | null> {
  const b = binding();
  if (b) return getBound(b, key, extra["if-none-match"]);
  return limited(() => getNow(key, extra));
}

/** Read through the R2 binding (Cloudflare): a 304-like result when the etag still matches. */
async function getBound(b: R2BucketLike, key: string, ifNoneMatch?: string): Promise<{ status: number; etag: string | null; body: Buffer } | null> {
  const o = await b.get(key, ifNoneMatch ? { onlyIf: { etagDoesNotMatch: ifNoneMatch.replace(/^W\//, "").replace(/"/g, "") } } : undefined);
  if (!o) return null;
  if (typeof o.arrayBuffer !== "function") return { status: 304, etag: o.httpEtag, body: Buffer.alloc(0) };
  return { status: 200, etag: o.httpEtag, body: Buffer.from(await o.arrayBuffer()) };
}

function getNow(key: string, extra: Record<string, string> = {}): Promise<{ status: number; etag: string | null; body: Buffer } | null> {
  const c = cfg()!;
  const path = `/${c.bucket}/${enc(key)}`;
  const now = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = now.slice(0, 8);
  const payload = sha256("");
  const headers: Record<string, string> = { host: c.host, "x-amz-content-sha256": payload, "x-amz-date": now };
  const names = Object.keys(headers).sort();
  const canonical = ["GET", path, "", ...names.map((n) => `${n}:${headers[n]}`), "", names.join(";"), payload].join("\n");
  const scope = `${day}/auto/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", now, scope, sha256(canonical)].join("\n");
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${c.secret}`, day), "auto"), "s3"), "aws4_request");
  const sig = createHmac("sha256", kSigning).update(toSign).digest("hex");
  const auth = `AWS4-HMAC-SHA256 Credential=${c.key}/${scope}, SignedHeaders=${names.join(";")}, Signature=${sig}`;
  return new Promise((resolve, reject) => {
    const req = (c.secure ? request : httpRequest)({ hostname: c.hostname, port: c.port || undefined, path, method: "GET", headers: { ...headers, ...extra, authorization: auth }, timeout: 15_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d: Buffer) => chunks.push(d));
      res.on("end", () => {
        const status = res.statusCode || 0;
        const etag = typeof res.headers.etag === "string" ? res.headers.etag : null;
        if (status === 404) return resolve(null);
        if (status !== 200 && status !== 304) return reject(Object.assign(new Error(`R2 ${status} for ${key}`), { status }));
        resolve({ status, etag, body: Buffer.concat(chunks) });
      });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("R2 timeout")));
    req.on("error", reject);
    req.end();
  });
}

/**
 * Content files never change for a given manifest sha (a release writes a new manifest), so reads are cached under
 * "<prefix>@<sha>/<key>": first in the isolate (small LRU), then in the colo's Cache API (shared by every isolate in the
 * data centre, free), and only then from R2. R2 GETs were the biggest line of the Cloudflare bill (Dec 2026: ~14M a
 * month for ~0.7M page requests, ~18 file reads per render).
 */
const MEM_BUDGET = 8 * 1024 * 1024; // isolates get 128 MB and the app already uses most of it
const mem = new Map<string, Buffer | null>();
let memBytes = 0;
function memGet(k: string): Buffer | null | undefined {
  if (!mem.has(k)) return undefined;
  const v = mem.get(k)!;
  mem.delete(k);
  mem.set(k, v); // most recently used last
  return v;
}
function memSet(k: string, v: Buffer | null) {
  const size = v ? v.length : 0;
  if (size > MEM_BUDGET / 8) return;
  const old = mem.get(k);
  if (old !== undefined) memBytes -= old ? old.length : 0;
  mem.set(k, v);
  memBytes += size;
  for (const [ok, ov] of mem) {
    if (memBytes <= MEM_BUDGET && mem.size <= 5000) break;
    mem.delete(ok);
    memBytes -= ov ? ov.length : 0;
  }
}

type CacheLike = { match(req: string): Promise<Response | undefined>; put(req: string, res: Response): Promise<void> };
const colo = (): CacheLike | null => {
  const c = (globalThis as { caches?: { default?: CacheLike } }).caches?.default;
  return c && typeof c.match === "function" ? c : null;
};
const coloUrl = (k: string) => `https://sdm-content.cache/${k.split("/").map(encodeURIComponent).join("/")}`;

/** `load` reads R2 (null = no such object; throws on failure, which is never cached). */
async function versioned(k: string, load: () => Promise<Buffer | null>): Promise<Buffer | null> {
  const hit = memGet(k);
  if (hit !== undefined) return hit;
  const c = colo();
  if (c) {
    try {
      const r = await c.match(coloUrl(k));
      if (r) {
        const body = r.status === 204 ? null : Buffer.from(await r.arrayBuffer());
        memSet(k, body);
        return body;
      }
    } catch {
      /* cache unavailable: read R2 */
    }
  }
  const body = await load();
  memSet(k, body);
  if (c) {
    const res = body ? new Response(new Uint8Array(body), { status: 200 }) : new Response(null, { status: 204 });
    res.headers.set("cache-control", "public, max-age=2592000");
    await c.put(coloUrl(k), res).catch(() => {});
  }
  return body;
}

/** The prefix's manifest, re-checked at most every CHECK_MS (a 304 when unchanged); null = unavailable. */
async function loadManifest(prefix: string): Promise<Manifest | null> {
  const slot = slotOf(prefix);
  if (slot.manifest && Date.now() - slot.manifest.checkedAt < CHECK_MS) return slot.manifest;
  if (!slot.manifest && Date.now() - slot.failedAt < 60_000) return null;
  return (async () => {
    try {
      const res = await get(`${prefix}/manifest.json`, slot.manifest?.etag ? { "if-none-match": slot.manifest.etag } : {});
      if (!res) throw new Error("no manifest");
      if (res.status === 304 && slot.manifest) {
        slot.manifest.checkedAt = Date.now();
        return slot.manifest;
      }
      const j = JSON.parse(res.body.toString("utf8")) as { sha: string; dirs: Record<string, string[]>; bundle?: unknown };
      slot.manifest = { sha: j.sha, dirs: new Map(Object.entries(j.dirs)), bundle: j.bundle ?? null, checkedAt: Date.now(), etag: res.etag };
      return slot.manifest;
    } catch (e) {
      slot.failedAt = Date.now();
      console.warn("[content-r2] unavailable, falling back:", (e as Error).message);
      return slot.manifest; // a stale manifest beats none
    }
  })();
}

/** Directory entries ("name" for files, "name/" for folders), or a file marker; null = not served from R2. */
export async function r2List(branch: string, path: string): Promise<{ kind: "dir"; entries: string[] } | { kind: "file" } | { kind: "missing" } | null> {
  return listAt(branch, path);
}

/** A file's text; undefined = not served from R2 (fall back), null = the file doesn't exist. */
export async function r2Read(branch: string, path: string): Promise<string | null | undefined> {
  return readAt(branch, path);
}

async function listAt(prefix: string, path: string): Promise<{ kind: "dir"; entries: string[] } | { kind: "file" } | { kind: "missing" } | null> {
  const m = await loadManifest(prefix);
  if (!m) return null;
  const clean = path.replace(/^\/+|\/+$/g, "");
  const entries = m.dirs.get(clean);
  if (entries) return { kind: "dir", entries };
  const parent = clean.includes("/") ? clean.slice(0, clean.lastIndexOf("/")) : "";
  const name = clean.slice(clean.lastIndexOf("/") + 1);
  return m.dirs.get(parent)?.includes(name) ? { kind: "file" } : { kind: "missing" };
}

async function readAt(prefix: string, path: string): Promise<string | null | undefined> {
  const m = await loadManifest(prefix);
  if (!m) return undefined;
  try {
    const key = `${prefix}/files/${path.replace(/^\/+/, "")}`;
    const body = await versioned(`${prefix}@${m.sha}/files/${path.replace(/^\/+/, "")}`, async () => (await get(key))?.body ?? null);
    return body ? body.toString("utf8") : null;
  } catch (e) {
    console.warn("[content-r2] read failed, falling back:", (e as Error).message);
    return undefined;
  }
}

/**
 * A source's file from R2 (path relative to the repo root, e.g. "resources/worlds/academy.yml").
 * undefined = R2 isn't configured or reachable (fall back), null = the file doesn't exist.
 */
export async function readContent(source: ContentSource, path: string, branch = defaultBranch(source)): Promise<string | null | undefined> {
  if (!r2ContentConfigured()) return undefined;
  return readAt(contentPrefix(source, branch), path);
}

/** A source's directory listing from R2 (see r2List); null = not served from R2. */
export async function listContent(source: ContentSource, path: string, branch = defaultBranch(source)) {
  if (!r2ContentConfigured()) return null;
  return listAt(contentPrefix(source, branch), path);
}

/** A source's manifest: its commit and its bundle entry (unchecked); null = not served from R2 or unavailable. */
export async function contentManifest(source: ContentSource, branch = defaultBranch(source)): Promise<{ sha: string; bundle: unknown } | null> {
  if (!r2ContentConfigured()) return null;
  const m = await loadManifest(contentPrefix(source, branch));
  return m ? { sha: m.sha, bundle: m.bundle } : null;
}

/**
 * A content bundle (<prefix>/bundles/<40-hex sha>.json, or a page bundle <prefix>/pages/v1-<40-hex tree>.json, beside
 * files/ and manifest.json) as raw bytes. undefined = not served from R2 or the read failed, null = no such object.
 * Only bundle keys: everything else is read with readContent.
 */
export async function readContentBundle(source: ContentSource, key: string, branch = defaultBranch(source)): Promise<Buffer | null | undefined> {
  if (!r2ContentConfigured() || !/^(?:bundles\/[0-9a-f]{40}|pages\/v1-[0-9a-f]{40})\.json$/.test(key)) return undefined;
  try {
    // bundle keys carry their own sha, so they never change
    const full = `${contentPrefix(source, branch)}/${key}`;
    return await versioned(full, async () => (await get(full))?.body ?? null);
  } catch (e) {
    console.warn("[content-r2] bundle read failed, falling back:", (e as Error).message);
    return undefined;
  }
}

/**
 * A derived object (<prefix>/derived/<name>.json, written by the site itself, never by the content sync): something the
 * site works out from the content once per content commit and keeps across deploys, which the Next data cache can't
 * (its keys carry the build id). Only through the Worker's R2 binding; undefined = no binding or the read failed.
 */
export async function readDerived(source: ContentSource, name: string, branch = defaultBranch(source)): Promise<string | null | undefined> {
  const b = binding();
  if (!b || process.env.SDM_R2 === "off" || !/^[a-z0-9-]+$/.test(name)) return undefined;
  try {
    const o = await b.get(`${contentPrefix(source, branch)}/derived/${name}.json`);
    if (!o) return null;
    return typeof o.text === "function" ? await o.text() : undefined;
  } catch (e) {
    console.warn("[content-r2] derived read failed:", (e as Error).message);
    return undefined;
  }
}

/** Write a derived object (see readDerived); best effort, false when it couldn't be written. */
export async function writeDerived(source: ContentSource, name: string, body: string, branch = defaultBranch(source)): Promise<boolean> {
  const b = binding();
  if (!b || typeof b.put !== "function" || process.env.SDM_R2 === "off" || !/^[a-z0-9-]+$/.test(name)) return false;
  try {
    await b.put(`${contentPrefix(source, branch)}/derived/${name}.json`, body, { httpMetadata: { contentType: "application/json" } });
    return true;
  } catch (e) {
    console.warn("[content-r2] derived write failed:", (e as Error).message);
    return false;
  }
}

/** POST /api/revalidate-courses: the next read re-checks the manifests at once. */
export function invalidateR2Manifest() {
  for (const slot of slots.values()) if (slot.manifest) slot.manifest.checkedAt = 0;
}
