import { strict as assert } from "node:assert";
import { test, before, beforeEach, after } from "node:test";
import { Pool } from "pg";
import Fastify from "fastify";
import { runPeople, discardHeld } from "./run-people";
import { membershipView, saveMembership } from "./membership";
import { startUpdate, updateProgress } from "./everyone";
import { peopleRoutes } from "../routes/people";
import { resetDb, configure, bzPerson, newPeopleWorld, peopleFetch, pcoRecord, PeopleWorld } from "../testutil";
import { setSetting } from "../settings";
import type { FetchFn } from "../types";

const url = process.env.TEST_DATABASE_URL;
const pool = new Pool({ connectionString: url });
let w: PeopleWorld;
const deps = () => ({ fetchFn: peopleFetch(w), sleep: async () => {} });
const start = () => setSetting(pool, "people_syncing", "on");
const membership = (id: string) => w.pco.get(id).attributes.membership;
const child = { value: "123", name: "Child" };

before(async () => { if (url) await resetDb(pool); });
after(async () => { await pool.end(); });
beforeEach(async () => {
  if (!url) return;
  await resetDb(pool);
  await configure(pool);
  w = newPeopleWorld(
    [bzPerson("42", { first: "Mary" }), bzPerson("43", { first: "Kid", status: child }), bzPerson("44", { first: "Ann" })],
    [pcoRecord("501", "Mary", "Smith", { remote: 42 }), pcoRecord("502", "Kid", "Smith", { remote: 43 }),
     pcoRecord("503", "Ann", "Smith", { remote: 44, membership: "Member" }), pcoRecord("504", "Pco", "Only", { membership: "Guest" })]
  );
});
const update = async () => {
  const r = await startUpdate(pool, "membership", deps());
  assert.equal(r.ok, true, r.error);
  await r.done;
  return updateProgress().membership!;
};

test("saving field mapping before the first sync doesn't lose the status values", { skip: !url }, async () => {
  await pool.query("INSERT INTO field_map VALUES ('1203833601','Status','membership')");
  await runPeople(pool, deps());
  await start();
  await runPeople(pool, deps());
  assert.equal(membership("501"), "Member");
});

test("a status saved as 'leave unchanged' stays that way", { skip: !url }, async () => {
  await saveMembership(pool, [{ breezeValue: "Member", pcoValue: "" }], deps());
  await runPeople(pool, deps());
  await start();
  await runPeople(pool, deps());
  assert.equal(membership("501"), null);
});

test("the view lists every Breeze status with its people and a suggested value", { skip: !url }, async () => {
  await runPeople(pool, deps());
  const v = await membershipView(pool, deps());
  assert.deepEqual(v.options.find((o) => o.value === "Member"), { value: "Member", count: 2, pco: "Member" });
  assert.deepEqual(v.options.find((o) => o.value === "Child"), { value: "Child", count: 1, pco: "" });
  assert.deepEqual(v.choices, ["Guest", "Member"]);
});

test("updates everyone already linked, only their membership, past the 50-person stop", { skip: !url }, async () => {
  await setSetting(pool, "people_hold_people", "1");
  await runPeople(pool, deps());
  await start();
  assert.equal((await runPeople(pool, deps())).heldAll, true);
  await saveMembership(pool, [{ breezeValue: "Member", pcoValue: "Member" }, { breezeValue: "Child", pcoValue: "Child" }], deps());
  w.writes.length = 0;
  const p = await update();
  assert.equal(membership("501"), "Member");
  assert.equal(membership("502"), "Child");
  assert.equal(membership("504"), "Guest");
  assert.deepEqual(w.writes.map((x) => [x.path, x.body.data.attributes]),
    [["/people/v2/people/501", { membership: "Member" }], ["/people/v2/people/502", { membership: "Child" }]]);
  assert.equal(p.updated, 2);
  assert.equal(p.already, 1);
  assert.equal(p.running, false);
});

test("corrects people the helper wrongly believes are done", { skip: !url }, async () => {
  await setSetting(pool, "people_hold_people", "1");
  await runPeople(pool, deps());
  await start();
  await runPeople(pool, deps());
  await discardHeld(pool, "42"); // marks Mary's membership as already sent
  await update();
  assert.equal(membership("501"), "Member");
});

test("nothing is written while syncing is off", { skip: !url }, async () => {
  await runPeople(pool, deps());
  const r = await startUpdate(pool, "membership", deps());
  assert.equal(r.ok, false);
  assert.equal(w.writes.length, 0);
});

test("a value PCO answers OK to but doesn't keep is reported, not recorded as sent", { skip: !url }, async () => {
  await runPeople(pool, deps());
  await start();
  await saveMembership(pool, [{ breezeValue: "Member", pcoValue: "Member" }], deps());
  const real = peopleFetch(w);
  const drops = (async (u: any, init: any) => {
    if (init?.method === "PATCH") return new Response(JSON.stringify({ data: { attributes: { membership: null } } }));
    return (real as any)(u, init);
  }) as unknown as FetchFn;
  const r = await startUpdate(pool, "membership", { fetchFn: drops, sleep: async () => {} });
  await r.done;
  const p = updateProgress().membership!;
  assert.equal(p.updated, 0);
  assert.match(p.problems[0], /didn't keep "Member".*\(1 person\)/);
  const l = (await pool.query("SELECT sent FROM person_links WHERE breeze_id = '42'")).rows[0];
  assert.notEqual(l.sent.attrs.membership, "Member");
});

test("pausing stops the update between people", { skip: !url }, async () => {
  await runPeople(pool, deps());
  await start();
  await saveMembership(pool, [{ breezeValue: "Member", pcoValue: "Member" }, { breezeValue: "Child", pcoValue: "Child" }], deps());
  const real = peopleFetch(w);
  const f = (async (u: any, init: any) => {
    const res = await (real as any)(u, init);
    if (init?.method === "PATCH") await setSetting(pool, "people_syncing", "off");
    return res;
  }) as unknown as FetchFn;
  const r = await startUpdate(pool, "membership", { fetchFn: f, sleep: async () => {} });
  await r.done;
  assert.equal(updateProgress().membership!.updated, 1);
  assert.equal(updateProgress().membership!.error, "Paused");
});

test("routes: view, save, update, progress", { skip: !url }, async () => {
  await runPeople(pool, deps());
  const app = Fastify();
  app.addHook("onRequest", async (req) => { req.headers["x-auth-roles"] ??= "admin"; }); // these tests act as a hub administrator unless they say otherwise
  await app.register(peopleRoutes, { db: pool, ...deps() });
  assert.equal((await app.inject({ url: "/api/people/membership" })).json().options.length >= 7, true);
  assert.equal((await app.inject({ method: "PUT", url: "/api/people/membership", payload: [{ breezeValue: 3 }] })).statusCode, 400);
  assert.equal((await app.inject({ method: "PUT", url: "/api/people/membership", payload: [{ breezeValue: "Child", pcoValue: "Child" }] })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: "/api/people/update/membership" })).statusCode, 409);
  await start();
  assert.equal((await app.inject({ method: "POST", url: "/api/people/update/membership" })).json().ok, true);
  for (let i = 0; i < 100 && (await app.inject({ url: "/api/people/update" })).json().membership.running; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(membership("502"), "Child");
  await app.close();
});
