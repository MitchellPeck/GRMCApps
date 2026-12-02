import { strict as assert } from "node:assert";
import { test, before, beforeEach, after } from "node:test";
import Fastify, { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { peopleRoutes } from "./routes/people";
import { resetDb, configure, bzPerson, newPeopleWorld, peopleFetch, pcoRecord, PeopleWorld } from "./testutil";
import { getSetting, setSetting } from "./settings";
import type { FetchFn } from "./types";

const url = process.env.TEST_DATABASE_URL;
const pool = new Pool({ connectionString: url });
let app: FastifyInstance;
let w: PeopleWorld;
let gate: Promise<void> = Promise.resolve();
const fetchFn = (async (u: any, init: any) => { await gate; return peopleFetch(w)(u, init); }) as unknown as FetchFn;

before(async () => {
  if (!url) return;
  await resetDb(pool);
  app = Fastify();
  await app.register(peopleRoutes, { db: pool, fetchFn, sleep: async () => {} });
  await app.ready();
});
after(async () => { await app?.close(); await pool.end(); });
beforeEach(async () => {
  if (!url) return;
  await resetDb(pool);
  await configure(pool);
  gate = Promise.resolve();
  w = newPeopleWorld([bzPerson("42", { first: "Mary", last: "Smith" }), bzPerson("44", { first: "New", last: "Person" })],
    [pcoRecord("501", "Mary", "Smith", { remote: 42, membership: "Member" })]);
});
const post = (u: string, payload?: any) => app.inject({ method: "POST", url: u, payload: payload ?? {} });

test("start refuses while Needs a look has undecided people", { skip: !url }, async () => {
  await post("/api/people/sync");
  const r = await post("/api/people/start");
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, "Finish Needs a look first");
  assert.notEqual(await getSetting(pool, "people_syncing"), "on");
});

test("review, start, then sync writes", { skip: !url }, async () => {
  await post("/api/people/sync");
  assert.equal((await post("/api/people/review/44", { skip: true })).statusCode, 200);
  assert.equal((await post("/api/people/start")).statusCode, 200);
  const r = await post("/api/people/sync");
  assert.equal(r.json().ok, true);
  assert.ok(w.writes.length > 0);
  assert.equal((await post("/api/people/pause")).statusCode, 200);
  assert.equal(await getSetting(pool, "people_syncing"), "off");
});

test("sync 409 while running", { skip: !url }, async () => {
  let open!: () => void;
  gate = new Promise((r) => { open = r; });
  const first = post("/api/people/sync");
  await new Promise((r) => setTimeout(r, 30));
  const second = await post("/api/people/sync");
  open();
  assert.equal(second.statusCode, 409);
  assert.equal((await first).statusCode, 200);
});

test("review needs exactly one action", { skip: !url }, async () => {
  assert.equal((await post("/api/people/review/44", {})).statusCode, 400);
  assert.equal((await post("/api/people/review/44", { skip: true, create: true })).statusCode, 400);
});

test("fields GET lists Breeze fields with targets; PUT rejects unknown targets", { skip: !url }, async () => {
  w.pco.set("x", pcoRecord("x", "A", "B"));
  const g = await app.inject({ method: "GET", url: "/api/people/fields" });
  assert.equal(g.statusCode, 200);
  const body = g.json();
  assert.ok(body.fields.some((f: any) => f.breezeName === "Status" && f.target === "membership"));
  assert.ok(body.targets.some((t: any) => t.value === "attr:birthdate"));
  const bad = await app.inject({ method: "PUT", url: "/api/people/fields", payload: [{ breezeFieldId: "1203833601", breezeName: "Status", target: "attr:password" }] });
  assert.equal(bad.statusCode, 400);
  const ok = await app.inject({ method: "PUT", url: "/api/people/fields", payload: [{ breezeFieldId: "2025072037", breezeName: "Notes", target: "skip" }] });
  assert.equal(ok.statusCode, 200);
});

test("values PUT replaces the value map for a field; blank removes", { skip: !url }, async () => {
  const r = await app.inject({ method: "PUT", url: "/api/people/values/1203833601",
    payload: [{ breezeValue: "Member", pcoValue: "Member" }, { breezeValue: "Guest", pcoValue: "" }] });
  assert.equal(r.statusCode, 200);
  const rows = (await pool.query("SELECT breeze_value, pco_value FROM value_map WHERE breeze_field_id = '1203833601'")).rows;
  assert.deepEqual(rows, [{ breeze_value: "Member", pco_value: "Member" }]);
  const g = (await app.inject({ method: "GET", url: "/api/people/values/1203833601" })).json();
  assert.ok(g.options.includes("Wish To Join"));
  assert.deepEqual(g.choices, ["Member"]);
});

test("skip statuses round-trip", { skip: !url }, async () => {
  await app.inject({ method: "PUT", url: "/api/people/skip-statuses", payload: ["Add to Newsletter"] });
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/people/skip-statuses" })).json(), ["Add to Newsletter"]);
});

test("status never includes keys", { skip: !url }, async () => {
  await setSetting(pool, "pco_secret", "TOPSECRET");
  const r = await app.inject({ method: "GET", url: "/api/people/status" });
  assert.equal(r.statusCode, 200);
  assert.ok(!r.body.includes("TOPSECRET"));
});

test("saving one field before the first sync keeps the defaults for the rest", { skip: !url }, async () => {
  await app.inject({ method: "PUT", url: "/api/people/fields", payload: [{ breezeFieldId: "2025072037", breezeName: "Notes", target: "skip" }] });
  await post("/api/people/sync");
  const t = (await pool.query("SELECT target FROM field_map WHERE breeze_name = 'Email'")).rows[0]?.target;
  assert.equal(t, "emails");
  assert.ok((await pool.query("SELECT 1 FROM value_map WHERE breeze_field_id = '1203833601' AND breeze_value = 'Member'")).rows[0]);
});

test("start refuses before a completed read", { skip: !url }, async () => {
  const r = await post("/api/people/start");
  assert.equal(r.statusCode, 409);
  assert.match(r.json().error, /Sync now first/);
});
