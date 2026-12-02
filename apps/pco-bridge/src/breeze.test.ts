import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { listEvents, listCalendars, listForms } from "./breeze";
import type { FetchFn } from "./types";

const fx = (n: string) => readFileSync(join(__dirname, "..", "src", "fixtures", n), "utf8");
const cfg = { subdomain: "grmc", apiKey: "SECRET-KEY" };
const reply = (body: string, status = 200): FetchFn =>
  (async () => new Response(body, { status })) as unknown as FetchFn;

test("listEvents parses the recorded fixture", async () => {
  const urls: string[] = [];
  const f = (async (u: any) => { urls.push(String(u)); return new Response(fx("breeze-events.json")); }) as unknown as FetchFn;
  const ev = await listEvents(cfg, "0", "2026-12-01", "2027-02-01", f);
  assert.equal(ev.length, 20);
  assert.deepEqual(ev[0], {
    instanceId: "353808763", seriesId: "4282986", calendarId: "0", name: "Grace Gathering Sunday School",
    startLocal: "2026-12-06 09:30", endLocal: "2026-12-06 10:30", allDay: false, locationIds: ["99142"],
  });
  assert.match(urls[0], /category_id=0/);
  assert.match(urls[0], /details=1/);
});

test("listEvents reads an all-day event as a date", async () => {
  const row = { id: "1", event_id: "2", name: "Office closed", category_id: "84919",
    start_datetime: "2026-12-25 00:00:00", end_datetime: "2026-12-25 23:59:00",
    details: { input_all_day: "1", location_ids_json: "" } };
  const [e] = await listEvents(cfg, "84919", "a", "b", reply(JSON.stringify([row])));
  assert.equal(e.allDay, true);
  assert.equal(e.startLocal, "2026-12-25 00:00");
  assert.deepEqual(e.locationIds, []);
});

test("listEvents throws at 500 rows", async () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({ id: String(i), event_id: "1", name: "x", category_id: "0",
    start_datetime: "2026-12-06 09:30:00", end_datetime: "2026-12-06 10:30:00", details: {} }));
  await assert.rejects(listEvents(cfg, "0", "a", "b", reply(JSON.stringify(rows))), /too many/);
});

test("listEvents throws on an undatable row", async () => {
  const row = { id: "1", event_id: "2", name: "x", category_id: "0", start_datetime: "soon", details: {} };
  await assert.rejects(listEvents(cfg, "0", "a", "b", reply(JSON.stringify([row]))), /date/);
});

test("listEvents throws on a non-array 200", async () => {
  await assert.rejects(listEvents(cfg, "0", "a", "b", reply(JSON.stringify({ error: "x" }))), /unexpected/);
});

test("errors never contain the key", async () => {
  await assert.rejects(listEvents(cfg, "0", "a", "b", reply("no", 401)), (e: any) => {
    assert.ok(!String(e).includes("SECRET-KEY")); assert.match(String(e), /401/); return true;
  });
});

test("listCalendars stringifies Main's numeric id", async () => {
  const cals = await listCalendars(cfg, reply(fx("breeze-calendars.json")));
  assert.deepEqual(cals[0], { id: "0", name: "Main" });
  assert.equal(cals.length, 10);
});

test("listForms reads active forms", async () => {
  const forms = await listForms(cfg, reply(fx("breeze-forms.json")));
  assert.equal(forms.length, 18);
  assert.deepEqual(forms[1], { formId: "1037646", name: "2nd Annual Missions Dinner", slug: "360b902867", createdOn: "2026-08-25" });
});

test("a network-level throw never carries the key", async () => {
  const f = (async () => { throw new TypeError('Headers.append: "SECRET-KEY\nx" is an invalid header value.'); }) as unknown as FetchFn;
  await assert.rejects(listEvents(cfg, "0", "a", "b", f), (e: any) => {
    assert.ok(!String(e).includes("SECRET-KEY"), String(e)); assert.match(String(e), /Couldn't reach Breeze/); return true;
  });
});
