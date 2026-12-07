#!/usr/bin/env node
// Restore a nightly database backup (cloudflare/db-backup.ts) into a Supabase project. Dry run unless told otherwise.
//
//   node scripts/backup/restore.mjs <backup dir>            check the files (sha-256, row counts) and print the plan
//   node scripts/backup/restore.mjs --r2 2026-12-07         download backups/2026-12-07/ from the sdm-db-backups bucket
//                                                           (wrangler, logged in or CLOUDFLARE_API_TOKEN with R2 read)
//                                                           into db-restore/2026-12-07/ first, then the same
// Options:
//   --tables a,b        only these tables (auth users are included unless --skip-auth)
//   --skip-auth         leave auth users alone
//   --sql <file>        write a SQL file that REPLACES the listed tables' contents (full restore, best fidelity):
//                       triggers and foreign-key checks off (session_replication_role = replica), identity columns
//                       keep their values, sequences are moved past the restored ids. Run it yourself with psql:
//                         psql "$TARGET_DB_URL" -v ON_ERROR_STOP=1 -1 -f restore.sql
//   --apply             write to the target over its REST API: auth users first (created with their ids, skipped when
//                       they exist), then every table upserted by primary key in batches (non-destructive: rows not
//                       in the backup stay). Triggers fire; "generated always" identity tables are refused by
//                       Postgres (use --sql for those).
//   --batch <n>         rows per REST upsert (default 500)
//   --allow-production  needed for --apply when the target is the live project
// Target (dry-run checks it when set, --apply writes to it): TARGET_SUPABASE_URL and TARGET_SERVICE_ROLE_KEY.
//
// Full restore of a lost project:
//   1. new Supabase project; apply supabase/migrations/*.sql in file-name order (SQL editor or psql). They also
//      schedule pg_cron jobs that call the live site (reminders, digest, email): unschedule them on a test project.
//   2. auth users: TARGET_... node scripts/backup/restore.mjs <dir> --apply --tables none   (creates users by id;
//      the sign-up trigger makes a fresh profile row each, replaced in step 3)
//   3. data: node scripts/backup/restore.mjs <dir> --sql restore.sql --skip-auth, then run it with psql as postgres
//      (Database settings: connection string). Storage files (avatars, notebook snips, case files) are not in the
//      backup.
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { gunzipSync } from "node:zlib";

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const valued = new Set(["--r2", "--tables", "--sql", "--batch"]);
const positional = args.filter((a, i) => !a.startsWith("--") && !valued.has(args[i - 1]));

const env = {};
for (const f of [".env", ".env.local"]) if (existsSync(f)) Object.assign(env, parseEnv(readFileSync(f, "utf8")));
Object.assign(env, process.env);

let dir = positional[0];
const r2Date = opt("--r2");
if (r2Date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r2Date)) die("--r2 takes a date: YYYY-MM-DD");
  dir = resolve("db-restore", r2Date);
  mkdirSync(dir, { recursive: true });
  const get = (name) =>
    execFileSync("npx", ["wrangler", "r2", "object", "get", `sdm-db-backups/backups/${r2Date}/${name}`, "--remote", "--file", join(dir, name)], { stdio: ["ignore", "ignore", "inherit"] });
  get("manifest.json");
  const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  for (const f of ["schema.json.gz", ...m.tables.filter((t) => !t.error).map((t) => t.file)]) get(f);
  console.log(`downloaded to ${dir}`);
}
if (!dir || !existsSync(join(dir, "manifest.json"))) die("usage: node scripts/backup/restore.mjs <backup dir with manifest.json> | --r2 YYYY-MM-DD [--tables a,b] [--skip-auth] [--sql file | --apply]");

const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
const schema = JSON.parse(gunzipSync(readFileSync(join(dir, "schema.json.gz"))).toString("utf8"));
const only = opt("--tables")?.split(",").filter(Boolean);
const skipAuth = flag("--skip-auth");
const sqlOut = opt("--sql");
const apply = flag("--apply");
const batch = Number(opt("--batch") || 500);
if (sqlOut && apply) die("--sql and --apply are separate steps: run one at a time");

console.log(`backup ${manifest.createdAt} from ${manifest.source}: ${manifest.totals.rows} rows in ${manifest.tables.length} files${manifest.ok ? "" : ` (WITH ERRORS: ${manifest.errors.join("; ")})`}`);

// ---- check every file against the manifest ----
const files = new Map(); // table -> { rows (parsed), entry }
let bad = 0;
for (const t of manifest.tables) {
  if (t.error) {
    console.log(`  ${t.table}: not in this backup (${t.error})`);
    continue;
  }
  const isAuth = t.table === "auth.users";
  if (isAuth ? skipAuth : only && !only.includes(t.table)) continue;
  const p = join(dir, t.file);
  if (!existsSync(p)) {
    console.log(`  ${t.table}: MISSING ${t.file}`);
    bad++;
    continue;
  }
  const gz = readFileSync(p);
  const sha = createHash("sha256").update(gz).digest("hex");
  const lines = gunzipSync(gz).toString("utf8").split("\n").filter(Boolean);
  if (sha !== t.sha256 || lines.length !== t.rows) {
    console.log(`  ${t.table}: CORRUPT (sha ${sha === t.sha256 ? "ok" : "differs"}, ${lines.length} rows vs ${t.rows})`);
    bad++;
    continue;
  }
  files.set(t.table, { entry: t, rows: lines.map((l) => JSON.parse(l)) });
}
if (only) for (const n of only) if (n !== "none" && !files.has(n)) console.log(`  ${n}: not in this backup`);
if (bad) die(`${bad} files failed the check: nothing restored`);

// ---- restore order: parents before children (foreign keys from PostgREST's schema) ----
const fkRe = /<fk table='([^']+)' column='([^']+)'\/>/;
const deps = new Map(); // table -> Set(parent tables)
const selfRefs = new Map(); // table -> [{ col, refCol }]
for (const [name, def] of Object.entries(schema.definitions || {})) {
  for (const [col, p] of Object.entries(def.properties || {})) {
    const m = (p.description || "").match(fkRe);
    if (!m) continue;
    if (m[1] === name) {
      if (!selfRefs.has(name)) selfRefs.set(name, []);
      selfRefs.get(name).push({ col, refCol: m[2] });
    } else {
      if (!deps.has(name)) deps.set(name, new Set());
      deps.get(name).add(m[1]);
    }
  }
}
const tables = [...files.keys()].filter((t) => t !== "auth.users").sort();
const order = [];
const seen = new Set();
const visit = (t, stack = new Set()) => {
  if (seen.has(t) || stack.has(t)) return;
  stack.add(t);
  for (const d of deps.get(t) || []) if (files.has(d)) visit(d, stack);
  seen.add(t);
  order.push(t);
};
for (const t of tables) visit(t);
/** columns of a table that exist in the schema (all of them, in the schema's order) */
const columnsOf = (t) => Object.keys(schema.definitions?.[t]?.properties || {});

console.log(`\nplan (${order.length} tables${files.has("auth.users") ? " + auth users first" : ""}):`);
if (files.has("auth.users")) console.log(`  auth.users ${files.get("auth.users").rows.length}`);
for (const t of order) console.log(`  ${t} ${files.get(t).rows.length}${deps.get(t) ? `  (after ${[...deps.get(t)].join(", ")})` : ""}`);

// ---- the SQL file: replace each table's contents, triggers and FK checks off ----
if (sqlOut) {
  const out = [];
  out.push(`-- Restore of the ${manifest.createdAt} backup (${manifest.source}). Generated by scripts/backup/restore.mjs.`);
  out.push(`-- REPLACES the contents of ${order.length} tables. Run as postgres: psql "$TARGET_DB_URL" -v ON_ERROR_STOP=1 -1 -f ${sqlOut}`);
  out.push("set session_replication_role = replica; -- no triggers, no foreign-key checks while loading");
  out.push("set statement_timeout = 0;");
  for (const t of order) {
    const rows = files.get(t).rows;
    const cols = columnsOf(t).filter((c) => rows.length === 0 || c in rows[0]);
    const q = (s) => `"${s.replace(/"/g, '""')}"`;
    const list = cols.map(q).join(", ");
    out.push(`\n-- ${t}: ${rows.length} rows`);
    out.push(`delete from public.${q(t)};`);
    // chunks of ~2 MB of JSON per statement
    let chunk = [];
    let size = 0;
    const flush = () => {
      if (!chunk.length) return;
      const json = "[" + chunk.join(",") + "]";
      let tag = "$bk$";
      while (json.includes(tag)) tag = `$bk${randomBytes(4).toString("hex")}$`;
      out.push(`insert into public.${q(t)} (${list}) overriding system value select ${list} from json_populate_recordset(null::public.${q(t)}, ${tag}${json}${tag}::json);`);
      chunk = [];
      size = 0;
    };
    for (const r of rows) {
      const s = JSON.stringify(r);
      chunk.push(s);
      size += s.length;
      if (size > 2_000_000) flush();
    }
    flush();
  }
  const names = order.map((t) => `'${t.replace(/'/g, "''")}'`).join(", ");
  out.push(`
-- identity / serial columns continue after the restored ids
do $$ declare r record; begin
  for r in select c.table_name, c.column_name, pg_get_serial_sequence(format('public.%I', c.table_name), c.column_name) as seq
           from information_schema.columns c where c.table_schema = 'public' and c.table_name = any(array[${names || "''"}]::text[]) loop
    if r.seq is not null then
      execute format('select setval(%L, coalesce((select max(%I) from public.%I), 0) + 1, false)', r.seq, r.column_name, r.table_name);
    end if;
  end loop;
end $$;
set session_replication_role = origin;`);
  writeFileSync(sqlOut, out.join("\n") + "\n");
  console.log(`\nwrote ${sqlOut} (${(Buffer.byteLength(out.join("\n")) / 1024 / 1024).toFixed(1)} MB). Nothing was written to any database.`);
}

// ---- the target: checked in a dry run, written with --apply ----
const turl = env.TARGET_SUPABASE_URL?.replace(/\/+$/, "");
const tkey = env.TARGET_SERVICE_ROLE_KEY;
if (!turl || !tkey) {
  if (apply) die("--apply needs TARGET_SUPABASE_URL and TARGET_SERVICE_ROLE_KEY");
  if (!sqlOut) console.log("\ndry run (set TARGET_SUPABASE_URL / TARGET_SERVICE_ROLE_KEY to check a target; --apply or --sql to restore)");
  process.exit(0);
}
const prodUrl = (env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/+$/, "");
if (apply && turl === prodUrl && !flag("--allow-production")) die(`the target is the live project (${turl}): add --allow-production if that is really meant`);
const H = { apikey: tkey, authorization: `Bearer ${tkey}` };

const tdoc = await (await fetch(`${turl}/rest/v1/`, { headers: { ...H, accept: "application/openapi+json" } })).json();
console.log(`\ntarget ${turl}:`);
let problems = 0;
for (const t of order) {
  const tcols = Object.keys(tdoc.definitions?.[t]?.properties || {});
  if (!tcols.length) {
    console.log(`  ${t}: MISSING in the target (apply supabase/migrations first)`);
    problems++;
    continue;
  }
  const rows = files.get(t).rows;
  const missing = rows.length ? Object.keys(rows[0]).filter((c) => !tcols.includes(c)) : [];
  const res = await fetch(`${turl}/rest/v1/${encodeURIComponent(t)}?select=*&limit=1`, { method: "HEAD", headers: { ...H, prefer: "count=exact" } });
  const now = res.headers.get("content-range")?.split("/")[1] ?? "?";
  if (missing.length) problems++;
  console.log(`  ${t}: ${now} rows now, ${rows.length} in backup${missing.length ? `; columns not in target: ${missing.join(", ")}` : ""}`);
}
if (!apply) {
  console.log(`\ndry run: nothing written${problems ? `; ${problems} problems above` : ""}. Add --apply to upsert over REST.`);
  process.exit(0);
}
if (problems) die(`${problems} problems with the target: nothing written`);

// auth users first: the tables' user_id columns point at auth.users
if (files.has("auth.users")) {
  let made = 0;
  let existed = 0;
  for (const u of files.get("auth.users").rows) {
    const have = await fetch(`${turl}/auth/v1/admin/users/${u.id}`, { headers: H });
    if (have.ok) {
      existed++;
      continue;
    }
    const body = {
      id: u.id,
      email: u.email || undefined,
      phone: u.phone || undefined,
      email_confirm: !!u.email_confirmed_at,
      phone_confirm: !!u.phone_confirmed_at,
      user_metadata: u.user_metadata || {},
      app_metadata: u.app_metadata || {},
    };
    const res = await fetch(`${turl}/auth/v1/admin/users`, { method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify(body) });
    if (res.ok) made++;
    else console.log(`  auth user ${u.id}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  }
  console.log(`auth.users: ${made} created, ${existed} already there`);
}

let failed = 0;
for (const t of order) {
  let rows = files.get(t).rows;
  const pk = files.get(t).entry.primaryKey || [];
  // a table that points at itself (comment replies): parents first
  const self = selfRefs.get(t) || [];
  if (self.length) {
    const done = new Set();
    const sorted = [];
    let left = rows;
    while (left.length) {
      const ready = left.filter((r) => self.every(({ col, refCol }) => r[col] == null || done.has(`${refCol}:${r[col]}`) || !rows.some((x) => x[refCol] === r[col])));
      if (!ready.length) {
        sorted.push(...left);
        break;
      }
      for (const r of ready) for (const { refCol } of self) done.add(`${refCol}:${r[refCol]}`);
      sorted.push(...ready);
      left = left.filter((r) => !ready.includes(r));
    }
    rows = sorted;
  }
  let ok = 0;
  for (let i = 0; i < rows.length; i += batch) {
    const part = rows.slice(i, i + batch);
    const q = pk.length ? `?on_conflict=${pk.map(encodeURIComponent).join(",")}` : "";
    const res = await fetch(`${turl}/rest/v1/${encodeURIComponent(t)}${q}`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json", prefer: `${pk.length ? "resolution=merge-duplicates," : ""}return=minimal,missing=default` },
      body: JSON.stringify(part),
    });
    if (res.ok) ok += part.length;
    else {
      failed++;
      console.log(`  ${t} rows ${i}-${i + part.length - 1}: ${res.status} ${(await res.text()).slice(0, 300)}`);
    }
  }
  console.log(`${t}: ${ok}/${rows.length} upserted`);
}
console.log(failed ? `\n${failed} batches failed (see above)` : "\ndone");
process.exit(failed ? 1 : 0);

function die(msg) {
  console.error(msg);
  process.exit(1);
}
