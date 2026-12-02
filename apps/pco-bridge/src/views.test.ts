import { strict as assert } from "node:assert";
import { test, before, beforeEach, after } from "node:test";
import { Pool } from "pg";
import { buildStatus, newEventsFor } from "./views";
import { resetDb, configure, okRun as recordOkRun } from "./testutil";

const url = process.env.TEST_DATABASE_URL;
const pool = new Pool({ connectionString: url });
const NOW = new Date("2026-12-02T15:00:00Z");

async function ev(id: string, name: string, start: string, o: { cal?: string; end?: string | null; loc?: string[] } = {}) {
  await pool.query("INSERT INTO breeze_events VALUES ($1,$2,$3,$4,$5,$6,false,$7)",
    [id, "S" + id, o.cal ?? "0", name, start, o.end ?? null, o.loc ?? []]);
}
async function pco(id: string, name: string, start: string, cal = "P1") {
  await pool.query("INSERT INTO pco_instances VALUES ($1,$2,$3,$4,$5,false,$6)", [id, "E" + id, cal, name, start, "https://pco/" + id]);
}
const snap = (name: string, start: string, o: Record<string, any> = {}) =>
  JSON.stringify({ name, startLocal: start, endLocal: null, allDay: false, location: "", ...o });
async function link(id: string, pcoId: string, s: string) {
  await pool.query("INSERT INTO event_links (breeze_instance_id, state, pco_instance_id, pco_event_id, snapshot, linked_at) VALUES ($1,'linked',$2,$3,$4,now())",
    [id, pcoId, "E" + pcoId, s]);
}
async function okRun() { await recordOkRun(pool); }

before(async () => { if (url) await resetDb(pool); });
after(async () => { await pool.end(); });
beforeEach(async () => {
  if (!url) return;
  await resetDb(pool);
  await configure(pool);
  await pool.query(`INSERT INTO calendar_map VALUES ('0','Main','P1','Sunday',false), ('88172','Choir','P2','Music',true)`);
});

test("new excludes linked, sent and near-miss events", { skip: !url }, async () => {
  await okRun();
  await ev("1", "Sunday School", "2026-12-06 09:30");
  await ev("2", "Advent Concert", "2026-12-20 16:00");
  await ev("3", "Christmas Eve Service", "2026-12-24 19:00");
  await ev("4", "New Year Brunch", "2027-01-03 11:00");
  await pco("90", "Sunday School", "2026-12-06 09:30");
  await pco("91", "Christmas Eve Candlelight", "2026-12-24 19:00");
  await link("1", "90", snap("Sunday School", "2026-12-06 09:30"));
  await pool.query("INSERT INTO downloads (id, calendar_id) VALUES (1,'0')");
  await pool.query("INSERT INTO event_links (breeze_instance_id, state, download_id, sent_at, snapshot) VALUES ('2','sent',1,now(),$1)", [snap("Advent Concert", "2026-12-20 16:00")]);
  const s = await buildStatus(pool, NOW);
  assert.deepEqual(s.newEvents, [{ calendarId: "0", breezeName: "Main", pcoCalendarName: "Sunday", count: 1 }]);
  assert.deepEqual((await newEventsFor(pool, "0", NOW)).map((e: any) => e.instanceId), ["4"]);
  assert.equal(s.needsLook.length, 1);
  assert.equal(s.needsLook[0].breezeId, "3");
  assert.equal(s.needsLook[0].candidates[0].pcoId, "91");
  assert.equal(s.waiting[0].count, 1);
  assert.equal(s.canDownload, true);
});

test("changed lists per-field diffs", { skip: !url }, async () => {
  await ev("1", "Men's Breakfast", "2026-12-13 08:30");
  await pco("90", "Men's Breakfast", "2026-12-13 08:00");
  await link("1", "90", snap("Men's Breakfast", "2026-12-13 08:00"));
  const s = await buildStatus(pool, NOW);
  assert.equal(s.changed.length, 1);
  assert.deepEqual(s.changed[0].diffs, [{ field: "startLocal", from: "2026-12-13 08:00", to: "2026-12-13 08:30" }]);
  assert.equal(s.changed[0].removed, false);
  assert.equal(s.changed[0].pcoUrl, "https://calendar.planningcenteronline.com/events/E90");
});

test("a newly named location shows as a change", { skip: !url }, async () => {
  await ev("1", "Choir", "2026-12-13 08:30", { loc: ["99142"] });
  await pool.query("INSERT INTO breeze_locations VALUES ('99142','Sanctuary')");
  await link("1", "90", snap("Choir", "2026-12-13 08:30"));
  const s = await buildStatus(pool, NOW);
  assert.deepEqual(s.changed[0].diffs, [{ field: "location", from: "", to: "Sanctuary" }]);
});

test("removed shows when the Breeze event is gone", { skip: !url }, async () => {
  await link("1", "90", snap("Advent Concert", "2026-12-20 16:00"));
  const s = await buildStatus(pool, NOW);
  assert.equal(s.changed.length, 1);
  assert.equal(s.changed[0].removed, true);
  assert.equal(s.changed[0].name, "Advent Concert");
});

test("past linked events are not listed", { skip: !url }, async () => {
  await link("1", "90", snap("Old Thing", "2026-11-20 16:00"));
  assert.equal((await buildStatus(pool, NOW)).changed.length, 0);
});

test("an event moved to an ignored calendar shows as removed only if it was linked or sent", { skip: !url }, async () => {
  await ev("5", "Choir Party", "2026-12-15 18:00", { cal: "88172" });
  assert.equal((await buildStatus(pool, NOW)).changed.length, 0);
  assert.deepEqual((await buildStatus(pool, NOW)).newEvents, []);
});

test("sent older than 7 days shows as sent-not-found", { skip: !url }, async () => {
  await pool.query("INSERT INTO downloads (id, calendar_id) VALUES (1,'0')");
  await ev("2", "Advent Concert", "2026-12-20 16:00");
  await pool.query("INSERT INTO event_links (breeze_instance_id, state, download_id, sent_at, snapshot) VALUES ('2','sent',1,$1,$2)",
    [new Date(NOW.getTime() - 8 * 864e5), snap("Advent Concert", "2026-12-20 16:00")]);
  const s = await buildStatus(pool, NOW);
  assert.equal(s.sentNotFound.length, 1);
  assert.equal(s.sentNotFound[0].breezeId, "2");
});

test("canDownload is false after a failed run", { skip: !url }, async () => {
  await okRun();
  await pool.query("INSERT INTO runs (finished_at, ok, error) VALUES (now(), false, 'Breeze returned 500')");
  const s = await buildStatus(pool, NOW);
  assert.equal(s.canDownload, false);
  assert.equal(s.lastRun!.error, "Breeze returned 500");
});

test("forms: to sort, missing and needs-look", { skip: !url }, async () => {
  await pool.query(`INSERT INTO breeze_forms VALUES ('f1','Homecoming BBQ 2026','abc','2026-08-01'), ('f2','Easter Lilies 2026','def','2026-02-01'),
    ('f3','Women of Grace Dinner and Speaker','ghi','2026-03-01'), ('f4','Text Message Consent Form','jkl','2025-01-01')`);
  await pool.query("INSERT INTO form_choices VALUES ('f2',true), ('f3',true), ('f4',false)");
  await pool.query("INSERT INTO pco_signups VALUES ('s9','Women of Grace Dinner','https://reg/s9')");
  const s = await buildStatus(pool, NOW);
  assert.deepEqual(s.formsToSort.map((f: any) => f.formId), ["f1"]);
  assert.deepEqual(s.formsMissing, [{ formId: "f2", name: "Easter Lilies 2026", url: "https://grmc.breezechms.com/form/def" }]);
  assert.equal(s.formsNeedsLook[0].formId, "f3");
  assert.equal(s.formsNeedsLook[0].candidates[0].pcoId, "s9");
});

test("changing the mapping after a check turns downloads off", { skip: !url }, async () => {
  await okRun();
  assert.equal((await buildStatus(pool, NOW)).canDownload, true);
  await pool.query("UPDATE calendar_map SET pco_calendar_id = 'P9' WHERE breeze_calendar_id = '0'");
  const s = await buildStatus(pool, NOW);
  assert.equal(s.canDownload, false);
  assert.equal(s.mappingChanged, true);
});

test("two identical sent events go to needs-look, not sent-not-found", { skip: !url }, async () => {
  await pool.query("INSERT INTO downloads (id, calendar_id) VALUES (1,'0')");
  for (const id of ["1", "2"]) {
    await ev(id, "Small Group", "2026-12-10 19:00");
    await pool.query("INSERT INTO event_links (breeze_instance_id, state, download_id, sent_at, snapshot) VALUES ($1,'sent',1,$2,$3)",
      [id, new Date(NOW.getTime() - 8 * 864e5), snap("Small Group", "2026-12-10 19:00")]);
  }
  await pco("90", "Small Group", "2026-12-10 19:00");
  await pco("91", "Small Group", "2026-12-10 19:00");
  const s = await buildStatus(pool, NOW);
  assert.deepEqual(s.needsLook.map((n: any) => n.breezeId).sort(), ["1", "2"]);
  assert.equal(s.sentNotFound.length, 0);
  assert.deepEqual(s.newEvents, []);
});

test("events on a calendar that is no longer synced are labelled unmapped, not removed", { skip: !url }, async () => {
  await pool.query(`INSERT INTO event_links (breeze_instance_id, state, pco_instance_id, pco_event_id, snapshot, linked_at, breeze_calendar_id)
    VALUES ('5','linked','90','E90',$1,now(),'88172'), ('6','linked','91','E91',$2,now(),'0')`,
    [snap("Choir Party", "2026-12-15 18:00"), snap("Gone For Real", "2026-12-16 18:00")]);
  const s = await buildStatus(pool, NOW);
  const byId = new Map(s.changed.map((c: any) => [c.breezeId, c]));
  assert.equal(byId.get("5").unmapped, true);
  assert.equal(byId.get("6").unmapped, false);
  assert.equal(byId.get("6").removed, true);
});
