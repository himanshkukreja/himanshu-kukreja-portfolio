// analytics_events retention: the rule (src/lib/analytics/retention.ts) and the job (cloudflare/analytics-retention.ts)
// against a fake PostgREST and an in-memory archive bucket. Run: node --test scripts/tests/analytics-retention.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import {
  archiveKey,
  firstSeenRows,
  isArchivable,
  learnerVisitorsOf,
  retentionCutoff,
  retentionDays,
  retentionMode,
  archivedBefore,
} from "../../src/lib/analytics/retention.ts";
import { runRetention, maybeRetain } from "../../cloudflare/analytics-retention.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-07T15:00:00Z");
const CUT = new Date(retentionCutoff(NOW, 185)).toISOString();
const iso = (daysAgo, h = 12) => new Date(NOW - daysAgo * DAY + (h - 15) * 3_600_000).toISOString();

test("settings: off by default, days clamped", () => {
  assert.equal(retentionMode(undefined), "off");
  assert.equal(retentionMode("yes"), "off");
  assert.equal(retentionMode("dry-run"), "dry-run");
  assert.equal(retentionMode("on"), "on");
  assert.equal(retentionDays(undefined), 185);
  assert.equal(retentionDays("30"), 100);
  assert.equal(retentionDays("400"), 400);
  assert.equal(retentionDays("abc"), 185);
  assert.equal(CUT, "2026-06-05T00:00:00.000Z");
  assert.equal(archivedBefore({}), null);
  assert.equal(archivedBefore({ ANALYTICS_RETENTION: "dry-run" }), null);
  assert.equal(archivedBefore({ ANALYTICS_RETENTION: "on" }, NOW), Date.parse(CUT));
});

test("rule: only old anonymous rows of browsers that never signed in, kept events stay", () => {
  const learners = new Set(["v-learner"]);
  const row = (o) => ({ id: "x", created_at: iso(200), user_id: null, visitor_id: "v-anon", event_type: "page_view", metadata: {}, ...o });
  assert.equal(isArchivable(row({}), CUT, learners), true);
  assert.equal(isArchivable(row({ created_at: iso(100) }), CUT, learners), false, "inside the window");
  assert.equal(isArchivable(row({ created_at: CUT }), CUT, learners), false, "the cutoff instant itself stays");
  assert.equal(isArchivable(row({ user_id: "u1" }), CUT, learners), false, "signed-in row");
  assert.equal(isArchivable(row({ visitor_id: "v-learner" }), CUT, learners), false, "browser that signed in later");
  for (const name of ["lecture_play", "stage_reach", "stage_done"]) assert.equal(isArchivable(row({ event_type: "event", metadata: { name } }), CUT, learners), false, name);
  assert.equal(isArchivable(row({ event_type: "event", metadata: { name: "lesson_open" } }), CUT, learners), true);
  assert.deepEqual([...learnerVisitorsOf([{ user_id: "u", visitor_id: "a" }, { user_id: null, visitor_id: "b" }])], ["a"]);
});

test("first seen: earliest row's source per browser, latest archived time", () => {
  const rows = [
    { id: "2", created_at: iso(300), visitor_id: "v", page_path: "/b", referrer_domain: "x.com" },
    { id: "1", created_at: iso(310), visitor_id: "v", page_path: "/a", referrer_domain: "google.com" },
    { id: "3", created_at: iso(250), visitor_id: "v", page_path: "/c" },
    { id: "4", created_at: iso(260), visitor_id: "w", page_path: "/w" },
  ];
  const out = firstSeenRows(rows);
  const v = out.find((r) => r.visitor_id === "v");
  assert.equal(v.first_seen, iso(310));
  assert.equal(v.last_archived, iso(250));
  assert.equal(v.page_path, "/a");
  assert.equal(v.referrer_domain, "google.com");
  assert.equal(v.utm_source, null);
  assert.equal(out.length, 2);
  assert.equal(archiveKey("2026-05-31T23:59:59.123456+00:00"), "archive/analytics_events/2026-05/2026-05-31.ndjson.gz");
});

/* ---------- a fake PostgREST over an in-memory table, and an in-memory bucket ---------- */

function fakeDb(rows) {
  const table = rows.map((r) => ({ ...r }));
  const calls = [];
  const firstSeen = new Map();
  const params = (u) => Object.fromEntries([...u.searchParams.entries()]);
  const listIn = (s) => decodeURIComponent(s).replace(/^in\.\(|\)$/g, "").split(",");
  const keep = (name) => ["lecture_play", "stage_reach", "stage_done"].includes(name);
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || "GET";
    const p = params(u);
    calls.push({ method, path: u.pathname, p });
    const json = (v) => new Response(JSON.stringify(v), { status: 200 });
    if (u.pathname === "/rest/v1/rpc/analytics_merge_first_seen") {
      const batch = JSON.parse(init.body).p;
      for (const r of batch) {
        const cur = firstSeen.get(r.visitor_id);
        if (!cur || r.first_seen < cur.first_seen) firstSeen.set(r.visitor_id, { ...r, last_archived: cur && cur.last_archived > r.last_archived ? cur.last_archived : r.last_archived });
      }
      return json(batch.length);
    }
    assert.equal(u.pathname, "/rest/v1/analytics_events");
    if (method === "DELETE") {
      const ids = new Set(listIn(p.id));
      assert.equal(p.user_id, "is.null");
      const cut = p.created_at.replace(/^lt\./, "");
      const gone = table.filter((r) => ids.has(r.id) && !r.user_id && Date.parse(r.created_at) < Date.parse(cut));
      for (const g of gone) table.splice(table.indexOf(g), 1);
      return json(gone.map((g) => ({ id: g.id })));
    }
    let out = table.slice().sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id));
    if (p.id?.startsWith("in.")) {
      const ids = new Set(listIn(p.id));
      return json(out.filter((r) => ids.has(r.id)));
    }
    if (p.user_id === "not.is.null") {
      out = out.filter((r) => r.user_id).sort((a, b) => a.id.localeCompare(b.id));
      if (p.id?.startsWith("gt.")) out = out.filter((r) => r.id > p.id.slice(3));
      return json(out.slice(0, Number(p.limit)).map((r) => ({ id: r.id, visitor_id: r.visitor_id })));
    }
    assert.equal(p.user_id, "is.null");
    const cut = p.created_at.replace(/^lt\./, "");
    assert.match(p.or, /metadata->>name\.not\.in\.\(lecture_play,stage_reach,stage_done\)/);
    out = out.filter((r) => !r.user_id && Date.parse(r.created_at) < Date.parse(cut) && (r.event_type !== "event" || !r.metadata?.name || !keep(r.metadata.name)));
    const off = Number(p.offset || 0);
    return json(out.slice(off, off + Number(p.limit)).map((r) => ({ id: r.id, created_at: r.created_at, user_id: r.user_id, visitor_id: r.visitor_id, event_type: r.event_type, name: r.metadata?.name ?? null })));
  };
  return { table, calls, firstSeen, fetch };
}

function memStore({ corrupt = false } = {}) {
  const files = new Map();
  return {
    files,
    async get(key) {
      const v = files.get(key);
      if (!v) return null;
      if (corrupt) {
        const c = v.slice();
        c[c.length - 1] ^= 1;
        return c;
      }
      return v;
    },
    async put(key, body) {
      files.set(key, body.slice());
    },
  };
}

function sample() {
  const rows = [];
  let n = 0;
  const add = (o) => rows.push({ id: `00000000-0000-0000-0000-${String(++n).padStart(12, "0")}`, user_id: null, visitor_id: "v-anon", event_type: "page_view", page_path: "/", metadata: {}, ...o });
  for (let i = 0; i < 30; i++) add({ created_at: iso(200 + (i % 3)), visitor_id: `v${i % 7}` }); // archivable, 3 days
  add({ created_at: iso(200), user_id: "u1", visitor_id: "v-learner" }); // signed in
  add({ created_at: iso(201), visitor_id: "v-learner" }); // that browser before sign-in
  add({ created_at: iso(201), event_type: "event", metadata: { name: "lecture_play", quest: "q" } }); // kept event
  add({ created_at: iso(201), event_type: "event", metadata: { name: "lesson_open" } }); // archivable event
  add({ created_at: iso(30) }); // recent
  return rows;
}

async function withFetch(fake, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = fake;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

test("dry run: reads only, writes nothing", async () => {
  const db = fakeDb(sample());
  const store = memStore();
  const r = await withFetch(db.fetch, () => runRetention({ supabaseUrl: "https://db.test", serviceKey: "k", mode: "dry-run", store, now: NOW }));
  assert.equal(r.ok, true, r.errors.join());
  assert.equal(r.archivable, 31);
  assert.equal(r.deleted, 0);
  assert.equal(store.files.size, 0);
  assert.ok(db.calls.every((c) => c.method === "GET"));
  assert.equal(db.table.length, 35);
});

test("on: archive per day, verified, first seen merged, exactly those ids deleted; a re-run changes nothing", async () => {
  const db = fakeDb(sample());
  const store = memStore();
  const before = db.table.map((r) => ({ ...r }));
  const r = await withFetch(db.fetch, () => runRetention({ supabaseUrl: "https://db.test", serviceKey: "k", mode: "on", store, now: NOW }));
  assert.equal(r.ok, true, r.errors.join());
  assert.equal(r.deleted, 31);
  assert.equal(db.table.length, 4);
  assert.deepEqual(db.table.map((r) => r.created_at === iso(30) || r.user_id === "u1" || r.visitor_id === "v-learner" || r.metadata?.name === "lecture_play").filter(Boolean).length, 4);
  // the archive holds every deleted row, byte for byte
  const archived = [];
  for (const [key, gz] of store.files) {
    assert.match(key, /^archive\/analytics_events\/2026-0[56]\/2026-0[56]-\d\d\.ndjson\.gz$/);
    for (const l of gunzipSync(gz).toString().split("\n")) if (l) archived.push(JSON.parse(l));
  }
  assert.equal(store.files.size, 3);
  const deleted = before.filter((b) => !db.table.some((t) => t.id === b.id));
  assert.deepEqual(archived.map((a) => a.id).sort(), deleted.map((d) => d.id).sort());
  for (const a of archived) assert.deepEqual(a, before.find((b) => b.id === a.id));
  assert.equal(db.firstSeen.size, 8); // v0..v6 + v-anon
  // every DELETE carried the rule's guards
  for (const c of db.calls.filter((c) => c.method === "DELETE")) {
    assert.equal(c.p.user_id, "is.null");
    assert.equal(c.p.created_at, `lt.${CUT}`);
  }
  // again: nothing left to do, the files stay as they were
  const snapshot = new Map([...store.files].map(([k, v]) => [k, Buffer.from(v).toString("hex")]));
  const r2 = await withFetch(db.fetch, () => runRetention({ supabaseUrl: "https://db.test", serviceKey: "k", mode: "on", store, now: NOW }));
  assert.equal(r2.ok, true);
  assert.equal(r2.archivable, 0);
  assert.deepEqual(new Map([...store.files].map(([k, v]) => [k, Buffer.from(v).toString("hex")])), snapshot);
});

test("on: a later run adds to a day's file instead of replacing it", async () => {
  const rows = sample();
  const db = fakeDb(rows);
  const store = memStore();
  await withFetch(db.fetch, () => runRetention({ supabaseUrl: "https://db.test", serviceKey: "k", mode: "on", store, now: NOW, maxRows: 10 }));
  assert.equal(db.table.length, 25);
  const r = await withFetch(db.fetch, () => runRetention({ supabaseUrl: "https://db.test", serviceKey: "k", mode: "on", store, now: NOW }));
  assert.equal(r.ok, true, r.errors.join());
  let n = 0;
  for (const gz of store.files.values()) n += gunzipSync(gz).toString().split("\n").filter(Boolean).length;
  assert.equal(n, 31);
});

test("on: a read-back that differs stops before anything is deleted", async () => {
  const db = fakeDb(sample());
  const r = await withFetch(db.fetch, () => runRetention({ supabaseUrl: "https://db.test", serviceKey: "k", mode: "on", store: memStore({ corrupt: true }), now: NOW }));
  assert.equal(r.ok, false);
  assert.match(r.errors.join(), /read-back/);
  assert.equal(r.deleted, 0);
  assert.equal(db.table.length, 35);
  assert.ok(!db.calls.some((c) => c.method === "DELETE" || c.method === "POST"));
});

test("on: no first-seen table (migration not applied) → nothing deleted", async () => {
  const db = fakeDb(sample());
  const fetch = async (url, init) => (String(url).includes("/rpc/") ? new Response('{"code":"PGRST202","message":"Could not find the function"}', { status: 404 }) : db.fetch(url, init));
  const r = await withFetch(fetch, () => runRetention({ supabaseUrl: "https://db.test", serviceKey: "k", mode: "on", store: memStore(), now: NOW }));
  assert.equal(r.ok, false);
  assert.equal(r.deleted, 0);
  assert.equal(db.table.length, 35);
});

test("cron gate: off by default, needs last night's ok backup when on", async () => {
  const bucket = (files) => ({
    async get(k) {
      return k in files ? { json: async () => files[k], arrayBuffer: async () => new ArrayBuffer(0) } : null;
    },
    async put() {
      throw new Error("no writes expected");
    },
  });
  const env = { SUPABASE_URL: "https://db.test", SUPABASE_SERVICE_ROLE_KEY: "k", DB_BACKUP: "on", DB_BACKUPS: bucket({}) };
  const at0 = Date.parse("2026-12-08T00:07:00Z");
  assert.equal(await maybeRetain(env, at0, () => {}), null, "no var: off");
  assert.equal(await maybeRetain({ ...env, ANALYTICS_RETENTION: "on" }, Date.parse("2026-12-08T05:07:00Z"), () => {}), null, "outside its hours");
  const logs = [];
  assert.equal(await maybeRetain({ ...env, ANALYTICS_RETENTION: "on" }, at0, (m) => logs.push(m)), null, "no backup manifest");
  assert.match(logs.join(), /backups\/2026-12-07 is missing/);
  logs.length = 0;
  const bad = { ...env, ANALYTICS_RETENTION: "on", DB_BACKUPS: bucket({ "backups/2026-12-07/manifest.json": { ok: false } }) };
  assert.equal(await maybeRetain(bad, at0, (m) => logs.push(m)), null, "backup had errors");
});
