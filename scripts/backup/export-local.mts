// The nightly database backup (cloudflare/db-backup.ts), run on this machine into a folder instead of R2. Read-only
// against the database. Usage (Node 22.18+, which runs TypeScript as is):
//   node scripts/backup/export-local.mts <out dir> [table,table...]
// Settings: NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from the environment or .env / .env.local.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import { runBackup } from "../../cloudflare/db-backup.ts";

const [out, only] = process.argv.slice(2);
if (!out) {
  console.error("usage: node scripts/backup/export-local.mts <out dir> [table,table...]");
  process.exit(1);
}
const env: Record<string, string | undefined> = {};
for (const f of [".env", ".env.local"]) if (existsSync(f)) Object.assign(env, parseEnv(readFileSync(f, "utf8")));
Object.assign(env, process.env);
const url = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL;
const key = env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set");
  process.exit(1);
}

const prefix = `backups/${new Date().toISOString().slice(0, 10)}`;
const cpu0 = process.cpuUsage();
const t0 = performance.now();
const m = await runBackup({
  supabaseUrl: url,
  serviceKey: key,
  prefix,
  only: only ? only.split(",") : undefined,
  log: (s) => console.log(s),
  sink: {
    async put(path, body) {
      const file = join(out, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, body);
    },
  },
});
const cpu = process.cpuUsage(cpu0);
const wall = performance.now() - t0;
const kb = (n: number) => (n / 1024).toFixed(1);
for (const t of [...m.tables].sort((a, b) => b.rawBytes - a.rawBytes)) {
  const drift = t.counted !== null && t.counted !== t.rows ? ` (count said ${t.counted})` : "";
  console.log(`${t.table.padEnd(32)} ${String(t.rows).padStart(7)} rows${drift}  ${kb(t.rawBytes).padStart(9)} KB raw  ${kb(t.bytes).padStart(8)} KB gz  ${String(t.ms).padStart(6)} ms  ${t.pages} pages${t.error ? "  ERROR " + t.error : ""}`);
}
console.log(`\n${join(out, prefix)}: ${m.totals.tables} tables, ${m.totals.rows} rows, ${kb(m.totals.rawBytes)} KB raw, ${kb(m.totals.bytes)} KB gz`);
console.log(`wall ${(wall / 1000).toFixed(2)} s, CPU user ${(cpu.user / 1000).toFixed(0)} ms + system ${(cpu.system / 1000).toFixed(0)} ms, peak RSS ${(process.resourceUsage().maxRSS / 1024).toFixed(0)} MB`);
console.log(m.ok ? "ok" : `ERRORS:\n${m.errors.join("\n")}`);
process.exit(m.ok ? 0 : 1);
