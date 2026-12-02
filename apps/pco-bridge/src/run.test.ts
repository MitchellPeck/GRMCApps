import { strict as assert } from "node:assert";
import { test, before, beforeEach, after } from "node:test";
import { Pool } from "pg";
import { runCheck, lastRun } from "./run";
import { buildStatus } from "./views";
import { resetDb, configure, World, worldFetch, bzEvent, pcoInstance } from "./testutil";

const url = process.env.TEST_DATABASE_URL;
const pool = new Pool({ connectionString: url });
const NOW = new Date("2026-12-02T15:00:00Z");
const deps = (w: World) => ({ fetchFn: worldFetch(w), sleep: async () => {}, now: NOW });
let w: World;

before(async () => { if (url) await resetDb(pool); });
after(async () => { await pool.end(); });
beforeEach(async () => {
  if (!url) return;
  await resetDb(pool);
  await configure(pool);
  await pool.query(`INSERT INTO calendar_map VALUES ('0','Main','P1','Sunday',false), ('88172','Choir','P2','Music',false), ('101284','Internal','','',true)`);
  w = {
    breezeEvents: {
      "0": [bzEvent("1", "Sunday School", "2026-12-06 09:30", { end: "2026-12-06 10:30:00", loc: "99142" }), bzEvent("2", "Advent Concert", "2026-12-20 16:00")],
      "88172": [bzEvent("3", "Choir Rehearsal", "2026-12-10 19:00")],
    },
    forms: [{ id: "f1", name: "Homecoming BBQ 2026", url_slug: "abc", created_on: "2026-08-01 10:00:00" }],
    pco: { P1: [pcoInstance("90", "Sunday School", "2026-12-06T14:30:00Z")], P2: [] },
    signups: [{ id: "s1", attributes: { name: "Homecoming BBQ 2026" } }],
    seen: [],
  };
});

test("first run caches and auto-links exact matches", { skip: !url }, async () => {
  await pool.query("INSERT INTO form_choices VALUES ('f1', true)");
  const r = await runCheck(pool, deps(w));
  assert.equal(r.ok, true, r.error);
  assert.equal((await pool.query("SELECT count(*)::int n FROM breeze_events")).rows[0].n, 3);
  const links = (await pool.query("SELECT * FROM event_links")).rows;
  assert.equal(links.length, 1);
  assert.equal(links[0].breeze_instance_id, "1");
  assert.equal(links[0].state, "linked");
  assert.equal(links[0].pco_instance_id, "90");
  assert.equal(links[0].snapshot.startLocal, "2026-12-06 09:30");
  assert.deepEqual((await pool.query("SELECT form_id, pco_signup_id FROM form_links")).rows, [{ form_id: "f1", pco_signup_id: "s1" }]);
  assert.deepEqual((await pool.query("SELECT location_id FROM breeze_locations")).rows, [{ location_id: "99142" }]);
  assert.equal((await lastRun(pool))!.ok, true);
});

test("unsorted forms are cached but not linked", { skip: !url }, async () => {
  await runCheck(pool, deps(w));
  assert.equal((await pool.query("SELECT count(*)::int n FROM breeze_forms")).rows[0].n, 1);
  assert.equal((await pool.query("SELECT count(*)::int n FROM form_links")).rows[0].n, 0);
});

test("a failing PCO read leaves caches untouched", { skip: !url }, async () => {
  await runCheck(pool, deps(w));
  w.breezeEvents["0"] = [];
  w.fail = (u) => (u.includes("event_instances") ? 500 : null);
  const r = await runCheck(pool, deps(w));
  assert.equal(r.ok, false);
  assert.match(r.error, /500/);
  assert.equal((await pool.query("SELECT count(*)::int n FROM breeze_events")).rows[0].n, 3);
  const lr = await lastRun(pool);
  assert.equal(lr!.ok, false);
});

test("a failing second calendar leaves caches untouched", { skip: !url }, async () => {
  await runCheck(pool, deps(w));
  w.breezeEvents["0"] = [];
  w.fail = (u) => (u.includes("category_id=88172") ? 503 : null);
  assert.equal((await runCheck(pool, deps(w))).ok, false);
  assert.equal((await pool.query("SELECT count(*)::int n FROM breeze_events")).rows[0].n, 3);
});

test("ignored and unmapped calendars are not read", { skip: !url }, async () => {
  await runCheck(pool, deps(w));
  assert.ok(!w.seen.some((u) => u.includes("category_id=101284")));
});

test("refuses without config", { skip: !url }, async () => {
  await pool.query("DELETE FROM settings");
  const r = await runCheck(pool, deps(w));
  assert.equal(r.ok, false);
  assert.match(r.error, /set up/);
});

test("a sent event links even after a Breeze rename", { skip: !url }, async () => {
  await pool.query("INSERT INTO downloads (id, calendar_id) VALUES (1, '0')");
  await pool.query(`INSERT INTO event_links (breeze_instance_id, state, download_id, sent_at, snapshot)
    VALUES ('2','sent',1,now(),'{"name":"Advent Concert","startLocal":"2026-12-20 16:00","endLocal":null,"allDay":false,"location":""}')`);
  w.breezeEvents["0"][1] = bzEvent("2", "Advent Concert (moved)", "2026-12-20 18:00");
  w.pco.P1.push(pcoInstance("91", "Advent Concert", "2026-12-20T21:00:00Z"));
  await runCheck(pool, deps(w));
  const l = (await pool.query("SELECT state, pco_instance_id, snapshot FROM event_links WHERE breeze_instance_id='2'")).rows[0];
  assert.equal(l.state, "linked");
  assert.equal(l.pco_instance_id, "91");
  // PCO holds what was in the file, so the link keeps the sent copy and the edit shows as a change.
  assert.equal(l.snapshot.name, "Advent Concert");
  assert.equal(l.snapshot.startLocal, "2026-12-20 16:00");
  const s = await buildStatus(pool, deps(w).now);
  const c = s.changed.find((x) => x.breezeId === "2");
  assert.ok(c, "rename after sending shows under Changed");
  assert.deepEqual(c!.diffs.map((d) => d.field), ["name", "startLocal"]);
});

test("a second check while one is running is refused", { skip: !url }, async () => {
  const slow = { ...deps(w), sleep: () => new Promise<void>((r) => setTimeout(r, 50)) };
  const [a, b] = await Promise.all([runCheck(pool, slow), runCheck(pool, slow)]);
  assert.equal([a, b].filter((x) => x.ok).length, 1);
  assert.ok([a, b].some((x) => /already running/.test(x.error)));
});
