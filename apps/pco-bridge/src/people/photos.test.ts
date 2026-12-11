import { strict as assert } from "node:assert";
import { test, before, beforeEach, after } from "node:test";
import { Pool } from "pg";
import Fastify from "fastify";
import { runPeople } from "./run-people";
import { photosView, startPhotos, photoPath } from "./photos";
import { peopleRoutes } from "../routes/people";
import { resetDb, configure, bzPerson, newPeopleWorld, peopleFetch, pcoRecord, PeopleWorld } from "../testutil";
import { setSetting } from "../settings";

const url = process.env.TEST_DATABASE_URL;
const pool = new Pool({ connectionString: url });
let w: PeopleWorld;
const deps = () => ({ fetchFn: peopleFetch(w), sleep: async () => {} });
const avatar = (id: string) => w.pco.get(id).attributes.avatar;
const up = (f: string) => `img/profiles/upload/${f}.jpg`;

before(async () => { if (url) await resetDb(pool); });
after(async () => { await pool.end(); });
beforeEach(async () => {
  if (!url) return;
  await resetDb(pool);
  await configure(pool);
  w = newPeopleWorld(
    [bzPerson("42", { first: "Mary", photo: up("mary") }), bzPerson("43", { first: "Kid" }), bzPerson("44", { first: "Ann", photo: up("ann") })],
    [pcoRecord("501", "Mary", "Smith", { remote: 42, attrs: { avatar: "old" } }), pcoRecord("502", "Kid", "Smith", { remote: 43, attrs: { avatar: "own" } }),
     pcoRecord("503", "Ann", "Smith", { remote: 44 })]
  );
  await runPeople(pool, deps());
  await setSetting(pool, "people_syncing", "on");
});
const copy = async (mode: Parameters<typeof startPhotos>[1]) => {
  w.writes.length = 0;
  const r = await startPhotos(pool, mode, deps());
  await r.done;
  return r;
};

test("placeholders and odd paths aren't photos", () => {
  assert.equal(photoPath("img/profiles/upload/2498d7f78s.jpg"), "img/profiles/upload/2498d7f78s.jpg");
  for (const p of ["img/profiles/generic/blue.jpg", "", null, undefined, "img/profiles/../x", "https://evil.example/x.jpg"]) assert.equal(photoPath(p), null);
});

test("everyone: copies Breeze photos, replaces PCO's, leaves people without one alone", { skip: !url }, async () => {
  assert.equal((await copy({ everyone: true })).ok, true);
  assert.equal(avatar("501"), "us4-mary.jpg");
  assert.equal(avatar("502"), "own");
  assert.equal(avatar("503"), "us4-ann.jpg");
  assert.ok(w.writes.every((x) => Object.keys(x.body.data.attributes).join() === "avatar"));
  const v = await photosView(pool);
  assert.deepEqual([v.withPhoto, v.copied, v.on], [2, 2, true]);
});

test("automatic: nothing before 'everyone' was pressed, then only new or changed photos", { skip: !url }, async () => {
  await copy({ auto: true });
  assert.equal(w.writes.length, 0);
  await copy({ everyone: true });
  await copy({ auto: true });
  assert.equal(w.writes.length, 0);
  w.breeze[0] = bzPerson("42", { first: "Mary", photo: up("mary2") });
  w.breeze[2] = bzPerson("44", { first: "Ann" }); // photo deleted in Breeze
  await setSetting(pool, "people_hold_people", "1"); // other changes are on hold; photos still copy
  await runPeople(pool, deps());
  await copy({ auto: true });
  assert.equal(avatar("501"), "us4-mary2.jpg");
  assert.equal(avatar("503"), "us4-ann.jpg");
  assert.equal(w.writes.length, 1);
});

test("one: copies just that person and doesn't turn automatic copying on", { skip: !url }, async () => {
  await copy({ one: "44" });
  assert.equal(avatar("503"), "us4-ann.jpg");
  assert.equal(avatar("501"), "old");
  assert.equal((await photosView(pool)).on, false);
  assert.match((await startPhotos(pool, { one: "43" }, deps())).error!, /no photo/);
});

test("syncing off: nothing is copied", { skip: !url }, async () => {
  await setSetting(pool, "people_syncing", "off");
  assert.equal((await copy({ everyone: true })).ok, false);
  assert.equal(w.writes.length, 0);
});

test("a photo that fails is listed and doesn't stop the rest; the button retries it", { skip: !url }, async () => {
  w.fail = (_m, p) => (p.endsWith("/mary.jpg") ? 404 : null);
  await copy({ everyone: true });
  assert.equal(avatar("503"), "us4-ann.jpg");
  assert.deepEqual((await photosView(pool)).failed.map((f) => f.name), ["Mary Smith"]);
  w.fail = undefined;
  await copy({ everyone: true });
  assert.equal(avatar("501"), "us4-mary.jpg");
  assert.deepEqual((await photosView(pool)).failed, []);
});

test("the same failure over and over stops the copy", { skip: !url }, async () => {
  w.breeze = Array.from({ length: 12 }, (_, i) => bzPerson(String(100 + i), { first: "P" + i, photo: up("p" + i) }));
  w.pco = new Map(w.breeze.map((b, i) => [String(900 + i), pcoRecord(String(900 + i), b.first_name, "Smith", { remote: Number(b.id) })]));
  await runPeople(pool, deps());
  let uploads = 0;
  w.fail = (_m, p) => (p === "/v2/files" ? (uploads++, 403) : null);
  await copy({ everyone: true });
  assert.equal(uploads, 5);
  assert.match((await photosView(pool)).progress!.error, /403/);
});

test("routes: copy one, copy everyone, Sync now carries changed photos", { skip: !url }, async () => {
  const app = Fastify();
  app.addHook("onRequest", async (req) => { req.headers["x-auth-roles"] ??= "admin"; }); // these tests act as a hub administrator unless they say otherwise
  await app.register(peopleRoutes, { db: pool, ...deps() });
  const idle = async () => { for (let i = 0; i < 200 && (await app.inject({ url: "/api/people/photos" })).json().progress?.running; i++) await new Promise((r) => setTimeout(r, 10)); };
  const post = (u: string, payload?: any) => app.inject({ method: "POST", url: u, payload });
  assert.equal((await post("/api/people/photos/copy", {})).statusCode, 400);
  assert.equal((await post("/api/people/photos/copy", { one: "42" })).statusCode, 200);
  await idle();
  assert.equal(avatar("501"), "us4-mary.jpg");
  assert.equal((await post("/api/people/photos/copy", { everyone: true })).statusCode, 200);
  await idle();
  w.breeze[0] = bzPerson("42", { first: "Mary", photo: up("mary3") });
  await post("/api/people/sync");
  await idle();
  assert.equal(avatar("501"), "us4-mary3.jpg");
  await app.close();
});
