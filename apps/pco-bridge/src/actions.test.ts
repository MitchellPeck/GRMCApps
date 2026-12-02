import { strict as assert } from "node:assert";
import { test, before, beforeEach, after } from "node:test";
import { Pool } from "pg";
import * as A from "./actions";
import { buildStatus } from "./views";
import { resetDb, configure, okRun as recordOkRun } from "./testutil";

const url = process.env.TEST_DATABASE_URL;
const pool = new Pool({ connectionString: url });
const NOW = new Date("2026-12-02T15:00:00Z");

async function ev(id: string, name: string, start: string, loc: string[] = []) {
  await pool.query("INSERT INTO breeze_events VALUES ($1,$2,'0',$3,$4,NULL,false,$5)", [id, "S" + id, name, start, loc]);
}
const uids = (ics: string) => [...ics.matchAll(/UID:(\S+)/g)].map((m) => m[1]);

before(async () => { if (url) await resetDb(pool); });
after(async () => { await pool.end(); });
beforeEach(async () => {
  if (!url) return;
  await resetDb(pool);
  await configure(pool);
  await pool.query(`INSERT INTO calendar_map VALUES ('0','Main Calendar','P1','Sunday',false)`);
  await recordOkRun(pool);
  await ev("1", "Sunday School", "2026-12-06 09:30", ["99142"]);
  await ev("2", "Advent Concert", "2026-12-20 16:00");
  await pool.query("INSERT INTO breeze_locations VALUES ('99142','Room 12')");
});

test("download marks events sent and returns valid ics", { skip: !url }, async () => {
  const r = await A.createDownload(pool, "0", NOW);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(uids(r.ics).sort(), ["breeze-1@pco-bridge.grmc.app", "breeze-2@pco-bridge.grmc.app"]);
  assert.match(r.ics, /LOCATION:Room 12/);
  assert.equal(r.filename, "breeze-main-calendar-2026-12-02.ics");
  const links = (await pool.query("SELECT state, download_id FROM event_links")).rows;
  assert.equal(links.length, 2);
  assert.ok(links.every((l: any) => l.state === "sent" && Number(l.download_id) === r.downloadId));
});

test("second download right after the first has nothing new", { skip: !url }, async () => {
  await A.createDownload(pool, "0", NOW);
  const r = await A.createDownload(pool, "0", NOW);
  assert.deepEqual(r, { ok: false, error: "Nothing new to import" });
});

test("two concurrent downloads don't share events", { skip: !url }, async () => {
  const [a, b] = await Promise.all([A.createDownload(pool, "0", NOW), A.createDownload(pool, "0", NOW)]);
  const all = [a, b].flatMap((r) => (r.ok ? uids(r.ics) : []));
  assert.equal(all.length, 2);
  assert.equal(new Set(all).size, 2);
});

test("download refused after a failed run", { skip: !url }, async () => {
  await pool.query("INSERT INTO runs (finished_at, ok, error) VALUES (now(), false, 'x')");
  const r = await A.createDownload(pool, "0", NOW);
  assert.equal(r.ok, false);
  assert.match((r as any).error, /Check again first/);
});

test("download refused for an ignored calendar", { skip: !url }, async () => {
  await pool.query("UPDATE calendar_map SET ignored = true");
  assert.equal((await A.createDownload(pool, "0", NOW)).ok, false);
});

test("release puts events back under new", { skip: !url }, async () => {
  const r = await A.createDownload(pool, "0", NOW);
  assert.ok(r.ok);
  await A.releaseDownload(pool, (r as any).downloadId);
  assert.equal((await buildStatus(pool, NOW)).newEvents[0].count, 2);
  assert.equal((await buildStatus(pool, NOW)).waiting.length, 0);
});

test("release keeps events that already linked", { skip: !url }, async () => {
  const r: any = await A.createDownload(pool, "0", NOW);
  await pool.query("UPDATE event_links SET state='linked', pco_instance_id='90', pco_event_id='E90' WHERE breeze_instance_id='1'");
  await A.releaseDownload(pool, r.downloadId);
  assert.deepEqual((await pool.query("SELECT breeze_instance_id FROM event_links")).rows, [{ breeze_instance_id: "1" }]);
});

test("sendAgain only removes a sent link", { skip: !url }, async () => {
  await A.createDownload(pool, "0", NOW);
  await pool.query("UPDATE event_links SET state='linked' WHERE breeze_instance_id='1'");
  await A.sendAgain(pool, "1");
  await A.sendAgain(pool, "2");
  assert.deepEqual((await pool.query("SELECT breeze_instance_id FROM event_links")).rows, [{ breeze_instance_id: "1" }]);
});

test("sameEvent links with the current snapshot", { skip: !url }, async () => {
  await pool.query("INSERT INTO pco_instances VALUES ('91','E91','P1','Advent Concert!','2026-12-20 16:00',false,'u')");
  const r = await A.sameEvent(pool, "2", "91");
  assert.ok(r.ok);
  const l = (await pool.query("SELECT * FROM event_links WHERE breeze_instance_id='2'")).rows[0];
  assert.equal(l.state, "linked");
  assert.equal(l.pco_event_id, "E91");
  assert.equal(l.snapshot.name, "Advent Concert");
});

test("sameEvent refuses a PCO event already linked to another", { skip: !url }, async () => {
  await pool.query("INSERT INTO pco_instances VALUES ('91','E91','P1','x','2026-12-20 16:00',false,'u')");
  await A.sameEvent(pool, "2", "91");
  const r = await A.sameEvent(pool, "1", "91");
  assert.equal(r.ok, false);
});

test("different removes the candidate from needs-look", { skip: !url }, async () => {
  await pool.query("INSERT INTO pco_instances VALUES ('91','E91','P1','Advent Concert Choir','2026-12-20 16:00',false,'u')");
  assert.equal((await buildStatus(pool, NOW)).needsLook.length, 1);
  await A.differentEvent(pool, "2", "91");
  const s = await buildStatus(pool, NOW);
  assert.equal(s.needsLook.length, 0);
  assert.equal(s.newEvents[0].count, 2);
});

test("markDone on a changed event clears the diff", { skip: !url }, async () => {
  await pool.query(`INSERT INTO event_links (breeze_instance_id, state, pco_instance_id, pco_event_id, snapshot, linked_at)
    VALUES ('2','linked','91','E91','{"name":"Advent Concert","startLocal":"2026-12-20 15:00","endLocal":null,"allDay":false,"location":""}',now())`);
  assert.equal((await buildStatus(pool, NOW)).changed.length, 1);
  await A.markDone(pool, "2");
  assert.equal((await buildStatus(pool, NOW)).changed.length, 0);
});

test("markDone on a removed event deletes the link", { skip: !url }, async () => {
  await pool.query(`INSERT INTO event_links (breeze_instance_id, state, pco_instance_id, pco_event_id, snapshot, linked_at)
    VALUES ('77','linked','91','E91','{"name":"Gone","startLocal":"2026-12-20 15:00","endLocal":null,"allDay":false,"location":""}',now())`);
  await A.markDone(pool, "77");
  assert.equal((await pool.query("SELECT count(*)::int n FROM event_links WHERE breeze_instance_id='77'")).rows[0].n, 0);
});

test("forms: sort, link and not-same", { skip: !url }, async () => {
  await pool.query("INSERT INTO breeze_forms VALUES ('f1','Homecoming BBQ','a','2026-01-01'), ('f2','Text Consent','b','2026-01-01')");
  await pool.query("INSERT INTO pco_signups VALUES ('s1','Homecoming Picnic BBQ','u')");
  await A.sortForm(pool, "f1", true);
  await A.sortForm(pool, "f2", false);
  let s = await buildStatus(pool, NOW);
  assert.equal(s.formsToSort.length, 0);
  assert.equal(s.formsNeedsLook[0].formId, "f1");
  await A.differentSignup(pool, "f1", "s1");
  s = await buildStatus(pool, NOW);
  assert.equal(s.formsMissing[0].formId, "f1");
  assert.ok((await A.sameSignup(pool, "f1", "s1")).ok);
  assert.equal((await buildStatus(pool, NOW)).formsMissing.length, 0);
});

test("location names are saved trimmed", { skip: !url }, async () => {
  await A.nameLocation(pool, "99142", "  Fellowship Hall ");
  assert.equal((await pool.query("SELECT name FROM breeze_locations WHERE location_id='99142'")).rows[0].name, "Fellowship Hall");
});

test("download refused when the mapping changed since the last check", { skip: !url }, async () => {
  await pool.query("UPDATE calendar_map SET pco_calendar_id = 'P9'");
  const r = await A.createDownload(pool, "0", NOW);
  assert.equal(r.ok, false);
  assert.match((r as any).error, /mapping changed/);
});

test("sameEvent on a sent event keeps the sent snapshot", { skip: !url }, async () => {
  await A.createDownload(pool, "0", NOW);
  await pool.query("UPDATE breeze_events SET name = 'Advent Concert (moved)' WHERE instance_id = '2'");
  await pool.query("INSERT INTO pco_instances VALUES ('91','E91','P1','Advent Concert','2026-12-20 16:00',false,'u')");
  assert.ok((await A.sameEvent(pool, "2", "91")).ok);
  const l = (await pool.query("SELECT snapshot FROM event_links WHERE breeze_instance_id='2'")).rows[0];
  assert.equal(l.snapshot.name, "Advent Concert");
  assert.equal((await buildStatus(pool, NOW)).changed.length, 1);
});
