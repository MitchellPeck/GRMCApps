import { strict as assert } from "node:assert";
import { test, before, beforeEach, after } from "node:test";
import Fastify, { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { statusRoutes } from "./routes/status";
import { settingsRoutes } from "./routes/settings";
import { resetDb, configure, World, worldFetch, bzEvent } from "./testutil";
import { getSetting, setSetting } from "./settings";
import type { FetchFn } from "./types";

const url = process.env.TEST_DATABASE_URL;
const pool = new Pool({ connectionString: url });
let app: FastifyInstance;
let w: World;
let gate: Promise<void> = Promise.resolve();

const fetchFn = (async (u: any, init: any) => {
  await gate;
  const s = String(u);
  if (s.includes("/api/events/calendars/list")) return new Response(JSON.stringify([{ id: 0, name: "Main" }, { id: "88172", name: "Choir" }]));
  if (s.includes("/calendar/v2/calendars")) return new Response(JSON.stringify({ data: [{ id: "P1", attributes: { name: "Sunday" } }], links: {} }));
  return worldFetch(w)(u, init);
}) as unknown as FetchFn;

before(async () => {
  if (!url) return;
  await resetDb(pool);
  app = Fastify();
  await app.register(statusRoutes, { db: pool, fetchFn, sleep: async () => {} });
  await app.register(settingsRoutes, { db: pool, fetchFn });
  await app.ready();
});
after(async () => { await app?.close(); await pool.end(); });
beforeEach(async () => {
  if (!url) return;
  await resetDb(pool);
  await configure(pool);
  gate = Promise.resolve();
  await pool.query(`INSERT INTO calendar_map VALUES ('0','Main','P1','Sunday',false)`);
  w = { breezeEvents: { "0": [bzEvent("1", "Advent Concert", "2027-06-20 16:00")] }, forms: [], pco: { P1: [] }, signups: [], seen: [] };
});

test("status returns lists", { skip: !url }, async () => {
  const r = await app.inject({ method: "GET", url: "/api/status" });
  assert.equal(r.statusCode, 200);
  const s = r.json();
  assert.ok(Array.isArray(s.newEvents));
  assert.equal(s.canDownload, false);
});

test("check then download returns text/calendar with an attachment filename", { skip: !url }, async () => {
  assert.equal((await app.inject({ method: "POST", url: "/api/check" })).json().ok, true);
  const r = await app.inject({ method: "POST", url: "/api/downloads", payload: { calendarId: "0" } });
  assert.equal(r.statusCode, 200);
  assert.match(String(r.headers["content-type"]), /^text\/calendar/);
  assert.match(String(r.headers["content-disposition"]), /attachment; filename="breeze-main-\d{4}-\d{2}-\d{2}\.ics"/);
  assert.match(r.body, /UID:breeze-1@/);
});

test("download 409 when nothing new", { skip: !url }, async () => {
  await app.inject({ method: "POST", url: "/api/check" });
  await app.inject({ method: "POST", url: "/api/downloads", payload: { calendarId: "0" } });
  const r = await app.inject({ method: "POST", url: "/api/downloads", payload: { calendarId: "0" } });
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, "Nothing new to import");
});

test("check returns 409 while a check is running", { skip: !url }, async () => {
  let open!: () => void;
  gate = new Promise((r) => { open = r; });
  const first = app.inject({ method: "POST", url: "/api/check" });
  await new Promise((r) => setTimeout(r, 30));
  const second = await app.inject({ method: "POST", url: "/api/check" });
  open();
  assert.equal(second.statusCode, 409);
  assert.equal((await first).statusCode, 200);
});

test("settings GET never contains secrets", { skip: !url }, async () => {
  await setSetting(pool, "pco_secret", "TOPSECRET");
  const r = await app.inject({ method: "GET", url: "/api/settings" });
  assert.ok(!r.body.includes("TOPSECRET"));
});

test("PUT settings with a blank key keeps the old key", { skip: !url }, async () => {
  const r = await app.inject({ method: "PUT", url: "/api/settings", payload: { breezeApiKey: "", pcoSecret: "  ", horizonMonths: 6 } });
  assert.equal(r.statusCode, 200);
  assert.equal(await getSetting(pool, "breeze_api_key"), "k");
  assert.equal(await getSetting(pool, "pco_secret"), "s");
  assert.equal(await getSetting(pool, "horizon_months"), "6");
});

test("PUT settings rejects a bad timezone and a bad subdomain", { skip: !url }, async () => {
  assert.equal((await app.inject({ method: "PUT", url: "/api/settings", payload: { timezone: "Mars/Base" } })).statusCode, 400);
  assert.equal((await app.inject({ method: "PUT", url: "/api/settings", payload: { breezeSubdomain: "x.evil.com" } })).statusCode, 400);
});

test("calendars merges live Breeze and PCO lists with the saved mapping", { skip: !url }, async () => {
  const r = (await app.inject({ method: "GET", url: "/api/calendars" })).json();
  assert.deepEqual(r.pco, [{ id: "P1", name: "Sunday" }]);
  assert.deepEqual(r.breeze[0], { id: "0", name: "Main", pcoCalendarId: "P1", pcoCalendarName: "Sunday", ignored: false });
  assert.deepEqual(r.breeze[1], { id: "88172", name: "Choir", pcoCalendarId: "", pcoCalendarName: "", ignored: true });
  assert.deepEqual(r.errors, []);
});

test("PUT calendars saves the mapping", { skip: !url }, async () => {
  const r = await app.inject({ method: "PUT", url: "/api/calendars", payload: [{ id: "88172", name: "Choir", pcoCalendarId: "P1", pcoCalendarName: "Sunday", ignored: false }] });
  assert.equal(r.statusCode, 200);
  assert.equal((await pool.query("SELECT ignored FROM calendar_map WHERE breeze_calendar_id='88172'")).rows[0].ignored, false);
  assert.equal((await app.inject({ method: "PUT", url: "/api/calendars", payload: [{ id: 5 }] })).statusCode, 400);
});

test("event, form and location actions answer", { skip: !url }, async () => {
  assert.equal((await app.inject({ method: "POST", url: "/api/events/1/send-again" })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: "/api/events/1/same", payload: { pcoId: "nope" } })).statusCode, 409);
  assert.equal((await app.inject({ method: "POST", url: "/api/forms/f1/sort", payload: { counts: true } })).statusCode, 200);
  assert.equal((await app.inject({ method: "PUT", url: "/api/locations/99142", payload: { name: "Hall" } })).statusCode, 200);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/locations" })).json(), [{ id: "99142", name: "Hall" }]);
});

test("PUT settings rejects keys with spaces or control characters", { skip: !url }, async () => {
  for (const payload of [{ breezeApiKey: "abc\ndef" }, { breezeApiKey: "abc def" }, { pcoAppId: "a\u0000b" }, { pcoSecret: "x\ty" }]) {
    const r = await app.inject({ method: "PUT", url: "/api/settings", payload });
    assert.equal(r.statusCode, 400, JSON.stringify(payload));
  }
  assert.equal(await getSetting(pool, "breeze_api_key"), "k");
});
