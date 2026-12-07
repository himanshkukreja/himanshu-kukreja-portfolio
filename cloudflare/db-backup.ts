// Nightly backup of the Supabase database (the Free plan keeps none: no daily backups, no PITR; checked 7 Dec 2026).
// Every public table PostgREST can write (views are skipped) is read page by page with the service-role key and
// saved as gzipped NDJSON, one file per table, plus the auth users (GoTrue admin API), the PostgREST schema (columns,
// primary and foreign keys: restore order) and a manifest (row counts, sizes, sha-256, timings).
//
//   backups/YYYY-MM-DD/<table>.ndjson.gz   one JSON object per line, every column
//   backups/YYYY-MM-DD/auth_users.ndjson.gz
//   backups/YYYY-MM-DD/schema.json.gz      PostgREST's OpenAPI document
//   backups/YYYY-MM-DD/manifest.json       written last: a day without it is an incomplete backup
//
// Plain fetch, no supabase-js: this runs in the Worker's own scheduled handler (cloudflare/worker.ts), outside the
// OpenNext bundle, and is not reachable over HTTP. The same code runs locally with a folder as the sink
// (scripts/backup/export-local.mts). Memory: one table at a time, one page of rows plus that table's compressed
// bytes. Restore: scripts/backup/restore.mjs.

export type BackupSink = {
  put(path: string, body: Uint8Array, contentType: string, sha256Hex: string): Promise<void>;
};

export type TableResult = {
  table: string;
  file: string;
  rows: number;
  /** PostgREST's exact count at the start of the read (rows written during the read can differ by a few) */
  counted: number | null;
  bytes: number;
  rawBytes: number;
  sha256: string;
  ms: number;
  pages: number;
  primaryKey: string[];
  error?: string;
};

export type Manifest = {
  version: 1;
  createdAt: string;
  finishedAt: string;
  source: string;
  ms: number;
  ok: boolean;
  tables: TableResult[];
  skippedViews: string[];
  totals: { tables: number; rows: number; bytes: number; rawBytes: number };
  errors: string[];
};

type Opts = {
  supabaseUrl: string;
  serviceKey: string;
  sink: BackupSink;
  /** the folder for this backup, e.g. "backups/2026-12-07" */
  prefix: string;
  pageSize?: number;
  log?: (msg: string) => void;
  /** only these tables (tests) */
  only?: string[];
};

type OpenApi = {
  definitions?: Record<string, { properties?: Record<string, { description?: string; format?: string }> }>;
  paths?: Record<string, Record<string, unknown>>;
};

const enc = new TextEncoder();

const PLAIN = /^-?\d+(\.\d+)?$/;
/** a plain decimal without sign noise, leading or trailing zeros: "-001.500" -> "-1.5" */
function normDecimal(s: string): string {
  const neg = s.startsWith("-");
  const [i, f = ""] = (neg ? s.slice(1) : s).split(".");
  const int = i.replace(/^0+(?=\d)/, "");
  const frac = f.replace(/0+$/, "");
  return (neg && (int !== "0" || frac) ? "-" : "") + int + (frac ? "." + frac : "");
}

/**
 * JSON.parse that keeps numbers exactly as Postgres wrote them: a numeric with more digits than a double holds, or a
 * bigint past 2^53, stays a string (Postgres casts it back on restore). Uses the reviver's source text (V8 11.4+:
 * Workers and Node 21+); without it, plain JSON.parse.
 */
function parseExact(text: string): unknown {
  // a reviver makes JSON.parse ~5x slower (most of the backup's CPU): only when the page has a run of 16+ digits
  // (or digits and dots), the only numbers a double might not hold exactly
  if (!/\d[\d.]{15}/.test(text)) return JSON.parse(text);
  return JSON.parse(text, function (_k: string, v: unknown, ctx?: { source?: string }) {
    const src = ctx?.source;
    if (typeof v === "number" && src && PLAIN.test(src)) {
      const sv = String(v);
      if (!PLAIN.test(sv) || normDecimal(sv) !== normDecimal(src)) return src;
    }
    return v;
  } as (k: string, v: unknown) => unknown);
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function concat(chunks: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const c of chunks) n += c.byteLength;
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

/** a gzip stream that is read while it is written (no back-pressure stall); close() returns the compressed bytes */
function gzipper() {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const chunks: Uint8Array[] = [];
  const reading = (async () => {
    const reader = cs.readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
  })();
  let raw = 0;
  return {
    async write(text: string) {
      const b = enc.encode(text);
      raw += b.byteLength;
      await writer.write(b);
    },
    async close() {
      await writer.close();
      await reading;
      return { gz: concat(chunks), raw };
    },
  };
}

export async function gzipText(text: string) {
  const g = gzipper();
  await g.write(text);
  return g.close();
}

const PK_NOTE = /<pk\/>/;

/** tables (insertable: PostgREST offers POST) with their primary keys; read-only views are listed apart */
export function tablesFromOpenApi(doc: OpenApi): { tables: { name: string; pk: string[] }[]; views: string[] } {
  const tables: { name: string; pk: string[] }[] = [];
  const views: string[] = [];
  for (const [name, def] of Object.entries(doc.definitions || {})) {
    const path = doc.paths?.["/" + name];
    if (!path) continue;
    if (!("post" in path)) {
      views.push(name);
      continue;
    }
    const pk = Object.entries(def.properties || {})
      .filter(([, p]) => PK_NOTE.test(p.description || ""))
      .map(([c]) => c);
    tables.push({ name, pk });
  }
  tables.sort((a, b) => a.name.localeCompare(b.name));
  return { tables, views: views.sort() };
}

export async function runBackup(o: Opts): Promise<Manifest> {
  const started = Date.now();
  const createdAt = new Date(started).toISOString();
  const base = o.supabaseUrl.replace(/\/+$/, "");
  const pageSize = o.pageSize ?? 1000;
  const log = o.log ?? (() => {});
  const headers = { apikey: o.serviceKey, authorization: `Bearer ${o.serviceKey}` };
  const errors: string[] = [];
  const results: TableResult[] = [];

  async function get(url: string, extra: Record<string, string> = {}): Promise<Response> {
    let last = "";
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      try {
        const res = await fetch(url, { headers: { ...headers, ...extra } });
        if (res.ok) return res;
        last = `${res.status} ${(await res.text()).slice(0, 200)}`;
        if (res.status < 500 && res.status !== 429) break;
      } catch (e) {
        last = String(e);
      }
    }
    throw new Error(`GET ${url.replace(base, "")}: ${last}`);
  }

  async function save(name: string, gz: Uint8Array, contentType = "application/gzip") {
    const sha = await sha256Hex(gz);
    await o.sink.put(`${o.prefix}/${name}`, gz, contentType, sha);
    return sha;
  }

  // the table list and their keys: PostgREST's OpenAPI document (service key), saved with the backup as the schema
  const docText = await (await get(`${base}/rest/v1/`, { accept: "application/openapi+json" })).text();
  const doc = JSON.parse(docText) as OpenApi;
  await save("schema.json.gz", (await gzipText(docText)).gz);
  const found = tablesFromOpenApi(doc);
  const views = found.views;
  const tables = o.only ? found.tables.filter((t) => o.only!.includes(t.name)) : found.tables;
  log(`db-backup: ${tables.length} tables (${views.length} views skipped)`);

  for (const t of tables) {
    const t0 = Date.now();
    const file = `${t.name}.ndjson.gz`;
    const r: TableResult = { table: t.name, file, rows: 0, counted: null, bytes: 0, rawBytes: 0, sha256: "", ms: 0, pages: 0, primaryKey: t.pk };
    try {
      const g = gzipper();
      // one-column key: keyset paging (rows added during the read can't shift later pages); otherwise offset paging,
      // ordered by the whole key (or unordered when a table has none, which none has today)
      const keyset = t.pk.length === 1 ? t.pk[0] : null;
      const order = t.pk.length ? `&order=${t.pk.map((c) => `${encodeURIComponent(c)}.asc`).join(",")}` : "";
      let after: unknown = undefined;
      for (;;) {
        let url = `${base}/rest/v1/${encodeURIComponent(t.name)}?select=*${order}&limit=${pageSize}`;
        if (keyset && after !== undefined) url += `&${encodeURIComponent(keyset)}=gt.${encodeURIComponent(String(after))}`;
        else if (!keyset && r.rows) url += `&offset=${r.rows}`;
        const res = await get(url, r.pages === 0 ? { prefer: "count=exact" } : {});
        if (r.pages === 0) {
          const total = res.headers.get("content-range")?.split("/")[1];
          r.counted = total && total !== "*" ? Number(total) : null;
        }
        const rows = parseExact(await res.text()) as Record<string, unknown>[];
        r.pages++;
        if (!rows.length) break;
        let lines = "";
        for (const row of rows) lines += JSON.stringify(row) + "\n";
        await g.write(lines);
        r.rows += rows.length;
        if (keyset) after = rows[rows.length - 1][keyset];
        // a short page is the last one, unless the server caps pages below pageSize and the count says there's more
        if (rows.length < pageSize && (r.counted === null || r.rows >= r.counted)) break;
      }
      const { gz, raw } = await g.close();
      r.bytes = gz.byteLength;
      r.rawBytes = raw;
      r.sha256 = await save(file, gz);
    } catch (e) {
      r.error = e instanceof Error ? e.message : String(e);
      errors.push(`${t.name}: ${r.error}`);
    }
    r.ms = Date.now() - t0;
    results.push(r);
  }

  // auth users: GoTrue's admin list (no password hashes; sign-in is Google / email code). Restore recreates them by id.
  {
    const t0 = Date.now();
    const r: TableResult = { table: "auth.users", file: "auth_users.ndjson.gz", rows: 0, counted: null, bytes: 0, rawBytes: 0, sha256: "", ms: 0, pages: 0, primaryKey: ["id"] };
    try {
      const g = gzipper();
      const per = 1000;
      for (let page = 1; ; page++) {
        const res = await get(`${base}/auth/v1/admin/users?page=${page}&per_page=${per}`);
        if (page === 1) {
          const total = res.headers.get("x-total-count");
          r.counted = total ? Number(total) : null;
        }
        const body = parseExact(await res.text()) as { users?: Record<string, unknown>[] };
        const users = body.users || [];
        r.pages++;
        if (!users.length) break;
        let lines = "";
        for (const u of users) lines += JSON.stringify(u) + "\n";
        await g.write(lines);
        r.rows += users.length;
        if (users.length < per) break;
      }
      const { gz, raw } = await g.close();
      r.bytes = gz.byteLength;
      r.rawBytes = raw;
      r.sha256 = await save(r.file, gz);
    } catch (e) {
      r.error = e instanceof Error ? e.message : String(e);
      errors.push(`auth.users: ${r.error}`);
    }
    r.ms = Date.now() - t0;
    results.push(r);
  }

  const finished = Date.now();
  const manifest: Manifest = {
    version: 1,
    createdAt,
    finishedAt: new Date(finished).toISOString(),
    source: base,
    ms: finished - started,
    ok: errors.length === 0,
    tables: results,
    skippedViews: views,
    totals: {
      tables: results.length,
      rows: results.reduce((s, r) => s + r.rows, 0),
      bytes: results.reduce((s, r) => s + r.bytes, 0),
      rawBytes: results.reduce((s, r) => s + r.rawBytes, 0),
    },
    errors,
  };
  const m = enc.encode(JSON.stringify(manifest, null, 1));
  await o.sink.put(`${o.prefix}/manifest.json`, m, "application/json", await sha256Hex(m));
  log(`db-backup: ${manifest.ok ? "ok" : `${errors.length} errors`} — ${manifest.totals.rows} rows, ${manifest.totals.bytes} bytes gz, ${manifest.ms} ms`);
  return manifest;
}

// ---- the Worker's side: when to run, and R2 as the sink ----

type R2Like = {
  get(key: string): Promise<{ json<T>(): Promise<T> } | null>;
  put(key: string, value: Uint8Array, opts?: { httpMetadata?: { contentType?: string }; sha256?: string }): Promise<unknown>;
};

export type BackupEnv = {
  DB_BACKUPS?: R2Like;
  DB_BACKUP?: string;
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
};

/** UTC hours the hourly cron tries: 21:07 UTC (02:37 IST, the quietest hour), then 22 and 23 if that one failed */
export const BACKUP_HOURS = [21, 22, 23];

export const r2Sink = (bucket: R2Like): BackupSink => ({
  async put(path, body, contentType, sha) {
    await bucket.put(path, body, { httpMetadata: { contentType }, sha256: sha });
  },
});

/**
 * Called by the hourly cron. Runs the backup in the backup hours when today's manifest isn't in the bucket yet; does
 * nothing without the DB_BACKUPS binding and DB_BACKUP="on" (staging has neither: it shares production's database).
 * A scheduled event may run 15 minutes; from a Mac in India the whole backup took ~30 s and ~1.2 s of CPU (7 Dec 2026:
 * 35k rows, 33 MB of JSON, 6.4 MB gzipped).
 */
export async function maybeBackup(env: BackupEnv, scheduledTime: number, log: (m: string) => void = console.log): Promise<void> {
  if (env.DB_BACKUP !== "on" || !env.DB_BACKUPS) return;
  const now = new Date(scheduledTime || Date.now());
  if (!BACKUP_HOURS.includes(now.getUTCHours())) return;
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    log("db-backup: SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY missing");
    return;
  }
  const prefix = `backups/${now.toISOString().slice(0, 10)}`;
  // today's is done; a backup with errors is tried again the next hour
  const prev = await env.DB_BACKUPS.get(`${prefix}/manifest.json`);
  if (prev && (await prev.json<{ ok?: boolean }>().catch(() => null))?.ok) return;
  const m = await runBackup({ supabaseUrl: env.SUPABASE_URL, serviceKey: env.SUPABASE_SERVICE_ROLE_KEY, sink: r2Sink(env.DB_BACKUPS), prefix, log });
  if (!m.ok) console.error(`db-backup errors: ${m.errors.join(" | ")}`);
}
