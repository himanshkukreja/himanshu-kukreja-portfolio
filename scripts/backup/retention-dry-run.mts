// The analytics_events retention job (cloudflare/analytics-retention.ts) as a dry run from this machine: reads what the
// rule (src/lib/analytics/retention.ts) would archive and delete, prints the summary and each day's rows. Read-only:
// it never writes to the database or R2. Usage (Node 22.18+, which runs TypeScript as is):
//   node scripts/backup/retention-dry-run.mts [days]
// Settings: NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from the environment or .env / .env.local.
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { runRetention } from "../../cloudflare/analytics-retention.ts";
import { retentionDays } from "../../src/lib/analytics/retention.ts";

const env: Record<string, string | undefined> = {};
for (const f of [".env", ".env.local"]) if (existsSync(f)) Object.assign(env, parseEnv(readFileSync(f, "utf8")));
Object.assign(env, process.env);
const url = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL;
const key = env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set");
  process.exit(1);
}

const report = await runRetention({
  supabaseUrl: url,
  serviceKey: key,
  mode: "dry-run",
  days: retentionDays(process.argv[2] || env.ANALYTICS_RETENTION_DAYS),
  maxRows: 1_000_000,
  log: (s) => console.log(s),
});
for (const f of report.files) console.log(`  ${f.day}  ${String(f.rows).padStart(6)} rows  → ${f.key}`);
const { files, ...summary } = report;
console.log(JSON.stringify({ ...summary, files: files.length }, null, 1));
process.exit(report.ok ? 0 : 1);
