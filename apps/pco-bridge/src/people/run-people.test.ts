import { strict as assert } from "node:assert";
import { test, before, beforeEach, after } from "node:test";
import { Pool } from "pg";
import { runPeople, approveHeld, discardHeld, approveRun, resolveReview } from "./run-people";
import { resetDb, configure, bzPerson, newPeopleWorld, peopleFetch, pcoRecord, PeopleWorld } from "../testutil";
import { setSetting } from "../settings";

const url = process.env.TEST_DATABASE_URL;
const pool = new Pool({ connectionString: url });
let w: PeopleWorld;
const deps = () => ({ fetchFn: peopleFetch(w), sleep: async () => {} });
const start = () => setSetting(pool, "people_syncing", "on");
const q = async (sql: string, p: any[] = []) => (await pool.query(sql, p)).rows;

before(async () => { if (url) await resetDb(pool); });
after(async () => { await pool.end(); });
beforeEach(async () => {
  if (!url) return;
  await resetDb(pool);
  await configure(pool);
  w = newPeopleWorld(
    [bzPerson("42", { first: "Mary", last: "Smith" }), bzPerson("43", { first: "John", last: "Doe" }), bzPerson("44", { first: "New", last: "Person" })],
    [pcoRecord("501", "Mary", "Smith", { remote: 42, membership: "Member", emails: [{ id: "e1", address: "42@example.org", primary: true }] }),
     pcoRecord("502", "John", "Doe", { remote: 43, membership: "Member" })]
  );
});

test("before Start syncing nothing is written", { skip: !url }, async () => {
  const r = await runPeople(pool, deps());
  assert.equal(r.ok, true, r.error);
  assert.equal(w.writes.length, 0);
  assert.deepEqual((await q("SELECT breeze_id, pco_id FROM person_links ORDER BY 1")).map((x) => [x.breeze_id, x.pco_id]), [["42", "501"], ["43", "502"]]);
  assert.deepEqual(await q("SELECT breeze_id, kind FROM person_review"), [{ breeze_id: "44", kind: "breeze_only" }]);
  assert.ok((await q("SELECT count(*)::int n FROM field_map"))[0].n > 0, "default mapping seeded");
});

test("after Start syncing only differences are written", { skip: !url }, async () => {
  await runPeople(pool, deps());
  await resolveReview(pool, "44", { skip: true }, deps());
  await start();
  const r = await runPeople(pool, deps());
  assert.equal(r.ok, true, r.error);
  // Mary already had her email; her phone and address and the names Breeze always sends are new.
  const toMary = w.writes.filter((x) => x.path.includes("/people/501"));
  assert.ok(!toMary.some((x) => x.path.endsWith("/emails")), "existing email not re-added");
  assert.ok(toMary.some((x) => x.path.endsWith("/phone_numbers") && x.method === "POST"));
  assert.ok(!w.writes.some((x) => x.method === "POST" && x.path === "/people/v2/people"), "skipped person not created");
  w.writes.length = 0;
  assert.equal((await runPeople(pool, deps())).changed, 0);
  assert.equal(w.writes.length, 0, "second run writes nothing");
});

test("a failed Breeze page writes nothing", { skip: !url }, async () => {
  await start();
  w.fail = (_m, p) => (p === "/api/people" ? 500 : null);
  const r = await runPeople(pool, deps());
  assert.equal(r.ok, false);
  assert.equal(w.writes.length, 0);
});

test("a read with far fewer people than last time holds the run", { skip: !url }, async () => {
  w.breeze = Array.from({ length: 100 }, (_, i) => bzPerson(String(1000 + i)));
  await runPeople(pool, deps());
  await start();
  w.breeze = w.breeze.slice(0, 80);
  const r = await runPeople(pool, deps());
  assert.equal(r.ok, false);
  assert.match(r.error, /far fewer people/);
  assert.equal(w.writes.length, 0);
});

test("missing person is held as set inactive", { skip: !url }, async () => {
  await runPeople(pool, deps());
  await resolveReview(pool, "44", { skip: true }, deps());
  await start();
  await runPeople(pool, deps());
  w.writes.length = 0;
  w.breeze = w.breeze.filter((p) => p.id !== "43");
  await runPeople(pool, deps());
  assert.deepEqual(await q("SELECT breeze_id, reason FROM people_held"), [{ breeze_id: "43", reason: "set inactive" }]);
  assert.ok(!w.writes.some((x) => x.path.includes("/502")));
  await approveHeld(pool, "43", deps());
  assert.equal(w.pco.get("502").attributes.status, "inactive");
  assert.deepEqual(await q("SELECT * FROM people_held"), []);
});

test("name change is held, others apply", { skip: !url }, async () => {
  await runPeople(pool, deps());
  await resolveReview(pool, "44", { skip: true }, deps());
  await start();
  await runPeople(pool, deps());
  w.breeze[0] = bzPerson("42", { first: "Mary", last: "Jones" });
  await pool.query("INSERT INTO value_map VALUES ('1203833601','Guest','Guest') ON CONFLICT DO NOTHING");
  w.breeze[1] = bzPerson("43", { first: "John", last: "Doe", status: { value: "2", name: "Guest" } });
  await runPeople(pool, deps());
  assert.equal(w.pco.get("501").attributes.last_name, "Smith");
  assert.equal(w.pco.get("502").attributes.membership, "Guest");
  assert.deepEqual(await q("SELECT breeze_id, reason FROM people_held"), [{ breeze_id: "42", reason: "name change" }]);
});

test("discardHeld keeps PCO as it is and stops asking", { skip: !url }, async () => {
  await runPeople(pool, deps());
  await resolveReview(pool, "44", { skip: true }, deps());
  await start();
  await runPeople(pool, deps());
  w.breeze[0] = bzPerson("42", { first: "Mary", last: "Jones" });
  await runPeople(pool, deps());
  await discardHeld(pool, "42");
  await runPeople(pool, deps());
  assert.deepEqual(await q("SELECT * FROM people_held"), []);
  assert.equal(w.pco.get("501").attributes.last_name, "Smith");
});

test("mapping change over threshold holds the run", { skip: !url }, async () => {
  w.breeze = Array.from({ length: 60 }, (_, i) => bzPerson(String(1000 + i), { notes: "n" + i }));
  w.pco = new Map(w.breeze.map((b, i) => [String(600 + i), pcoRecord(String(600 + i), "Mary", "Smith", { remote: Number(b.id) })]));
  await runPeople(pool, deps());
  await start();
  await runPeople(pool, deps());
  w.writes.length = 0;
  await pool.query("UPDATE field_map SET target = 'custom:555' WHERE breeze_name = 'Notes'");
  const r = await runPeople(pool, deps());
  assert.equal(r.heldAll, true);
  assert.equal(w.writes.length, 0);
  await approveRun(pool);
  await runPeople(pool, deps());
  assert.equal(w.writes.filter((x) => x.path.endsWith("/field_data")).length, 60);
});

test("resumes without re-sending", { skip: !url }, async () => {
  w.breeze = Array.from({ length: 6 }, (_, i) => bzPerson(String(1000 + i)));
  w.pco = new Map(w.breeze.map((b, i) => [String(600 + i), pcoRecord(String(600 + i), "Mary", "Smith", { remote: Number(b.id) })]));
  await runPeople(pool, deps());
  await start();
  let n = 0;
  w.fail = (m) => (m !== "GET" && ++n > 3 ? 429 : null);
  const r1 = await runPeople(pool, deps());
  assert.equal(r1.ok, false);
  // Failed attempts aren't logged by the fake, so these are exactly the writes that succeeded.
  const key = (x: { method: string; path: string; body?: any }) => x.method + " " + x.path + " " + JSON.stringify(x.body ?? null);
  const done = w.writes.map(key);
  assert.equal(done.length, 3);
  w.fail = undefined;
  w.writes.length = 0;
  await runPeople(pool, deps());
  const again = w.writes.map(key);
  for (const d of done) assert.ok(!again.includes(d), "repeated: " + d);
  w.writes.length = 0;
  await runPeople(pool, deps());
  assert.equal(w.writes.length, 0, "all caught up");
});

test("approveHeld re-reads Breeze before writing", { skip: !url }, async () => {
  await runPeople(pool, deps());
  await resolveReview(pool, "44", { skip: true }, deps());
  await start();
  await runPeople(pool, deps());
  w.breeze[0] = bzPerson("42", { first: "Mary", last: "Jones" });
  await runPeople(pool, deps());
  w.breeze[0] = bzPerson("42", { first: "Mary", last: "Brown" });
  await approveHeld(pool, "42", deps());
  assert.equal(w.pco.get("501").attributes.last_name, "Brown");
});

test("PCO-only email survives a full sync", { skip: !url }, async () => {
  w.pco.get("501").emails.push({ id: "e2", address: "login@church.org", primary: false });
  await runPeople(pool, deps());
  await resolveReview(pool, "44", { skip: true }, deps());
  await start();
  w.breeze[0] = bzPerson("42", { first: "Mary", last: "Smith", emails: [{ address: "new@example.org", is_primary: "1", field_type: "email" }] });
  await runPeople(pool, deps());
  const emails = w.pco.get("501").emails.map((e: any) => e.address).sort();
  assert.deepEqual(emails, ["login@church.org", "new@example.org"]);
});

test("review: Same person links; Create creates after Start", { skip: !url }, async () => {
  w.pco.set("503", pcoRecord("503", "New", "Person"));
  await runPeople(pool, deps());
  assert.deepEqual(await q("SELECT breeze_id, kind FROM person_review"), [{ breeze_id: "44", kind: "candidates" }]);
  await resolveReview(pool, "44", { same: "503" }, deps());
  assert.deepEqual(await q("SELECT pco_id FROM person_links WHERE breeze_id = '44'"), [{ pco_id: "503" }]);
  assert.deepEqual(await q("SELECT * FROM person_review"), []);
});

test("Create new: created on the first synced run", { skip: !url }, async () => {
  await runPeople(pool, deps());
  await resolveReview(pool, "44", { create: true }, deps());
  assert.equal(w.writes.length, 0, "not before Start");
  await start();
  await runPeople(pool, deps());
  const created = w.writes.find((x) => x.method === "POST" && x.path === "/people/v2/people");
  assert.ok(created);
  assert.equal(created!.body.data.attributes.remote_id, 44);
  assert.equal((await q("SELECT count(*)::int n FROM person_links WHERE breeze_id = '44'"))[0].n, 1);
});

test("a skipped status is never created", { skip: !url }, async () => {
  w.breeze.push(bzPerson("45", { first: "Pat", last: "Lee", status: { value: "6", name: "Add to Newsletter" } }));
  await setSetting(pool, "people_skip_statuses", JSON.stringify(["Add to Newsletter"]));
  await runPeople(pool, deps());
  assert.deepEqual((await q("SELECT breeze_id FROM person_review ORDER BY 1")).map((x) => x.breeze_id), ["44"]);
  await resolveReview(pool, "44", { skip: true }, deps());
  await start();
  await runPeople(pool, deps());
  assert.ok(!w.writes.some((x) => x.method === "POST" && x.path === "/people/v2/people"));
});

test("change log shows contact entries as text", { skip: !url }, async () => {
  await runPeople(pool, deps());
  await resolveReview(pool, "44", { skip: true }, deps());
  await start();
  await runPeople(pool, deps());
  const to = (await q("SELECT to_value FROM people_changes WHERE what = 'addresses added' LIMIT 1"))[0].to_value;
  assert.equal(to, "1 Main St, Marietta, GA, 30062");
});

// ── final-review fixes ─────────────────────────────────────────────────────
async function synced() {
  await runPeople(pool, deps());
  await resolveReview(pool, "44", { skip: true }, deps());
  await start();
  await runPeople(pool, deps());
  w.writes.length = 0;
}

test("turning emails back on adopts PCO's existing email instead of adding a copy", { skip: !url }, async () => {
  await pool.query("INSERT INTO field_map VALUES ('1228357757','Email','skip')");
  await synced();
  await pool.query("UPDATE field_map SET target = 'emails' WHERE breeze_field_id = '1228357757'");
  await runPeople(pool, deps());
  assert.equal(w.pco.get("501").emails.length, 1, "no second copy of 42@example.org");
});

test("approval only covers the plan that was shown", { skip: !url }, async () => {
  await setSetting(pool, "people_hold_people", "1");
  await synced();
  await pool.query("INSERT INTO value_map VALUES ('1203833601','Guest','Guest') ON CONFLICT DO NOTHING");
  w.breeze[0] = bzPerson("42", { first: "Mary", last: "Smith", status: { value: "2", name: "Guest" }, notes: "hello" });
  w.breeze[1] = bzPerson("43", { first: "John", last: "Doe", status: { value: "2", name: "Guest" }, notes: "hi" });
  assert.equal((await runPeople(pool, deps())).heldAll, true);
  await approveRun(pool);
  await pool.query("UPDATE field_map SET target = 'custom:555' WHERE breeze_name = 'Notes'");
  const r = await runPeople(pool, deps());
  assert.equal(r.heldAll, true, "a different plan needs a new OK");
  assert.equal(w.writes.length, 0);
});

test("an interrupted approved run continues without asking again", { skip: !url }, async () => {
  w.breeze = Array.from({ length: 60 }, (_, i) => bzPerson(String(1000 + i)));
  w.pco = new Map(w.breeze.map((b, i) => [String(600 + i), pcoRecord(String(600 + i), "Mary", "Smith", { remote: Number(b.id) })]));
  await runPeople(pool, deps());
  await start();
  assert.equal((await runPeople(pool, deps())).heldAll, true);
  await approveRun(pool);
  let n = 0;
  w.fail = (m) => (m !== "GET" && ++n > 10 ? 429 : null);
  assert.equal((await runPeople(pool, deps())).ok, false);
  w.fail = undefined;
  const r = await runPeople(pool, deps());
  assert.equal(r.heldAll, false, "not held again");
  assert.equal(r.ok, true, r.error);
  w.writes.length = 0;
  await runPeople(pool, deps());
  assert.equal(w.writes.length, 0, "all done");
});

test("pause during a run stops further writes", { skip: !url }, async () => {
  w.breeze = Array.from({ length: 5 }, (_, i) => bzPerson(String(1000 + i)));
  w.pco = new Map(w.breeze.map((b, i) => [String(600 + i), pcoRecord(String(600 + i), "Mary", "Smith", { remote: Number(b.id) })]));
  await runPeople(pool, deps());
  await start();
  const base = peopleFetch(w);
  let paused = false;
  const f = (async (u: any, init: any) => {
    if (!paused && init?.method && init.method !== "GET") { paused = true; await setSetting(pool, "people_syncing", "off"); }
    return base(u, init);
  }) as any;
  await runPeople(pool, { fetchFn: f, sleep: async () => {} });
  const people = new Set(w.writes.map((x) => x.path.split("/")[4]));
  assert.equal(people.size, 1, "only the person already in progress");
});

test("approveHeld refuses while paused or with nothing held", { skip: !url }, async () => {
  await synced();
  assert.equal((await approveHeld(pool, "42", deps())).ok, false, "nothing held");
  w.breeze[0] = bzPerson("42", { first: "Mary", last: "Jones" });
  await runPeople(pool, deps());
  await setSetting(pool, "people_syncing", "off");
  assert.equal((await approveHeld(pool, "42", deps())).ok, false, "paused");
  assert.equal(w.pco.get("501").attributes.last_name, "Smith");
});

test("approving set inactive uses the last read, not a by-id lookup", { skip: !url }, async () => {
  await synced();
  const gone = w.breeze[1];
  w.breeze = w.breeze.filter((p) => p.id !== "43");
  await runPeople(pool, deps());
  // Breeze still answers by id for archived people.
  const base = peopleFetch(w);
  const f = (async (u: any, init: any) => (String(u).includes("/api/people/43") ? new Response(JSON.stringify(gone)) : base(u, init))) as any;
  assert.equal((await approveHeld(pool, "43", { fetchFn: f, sleep: async () => {} })).ok, true);
  assert.equal(w.pco.get("502").attributes.status, "inactive");
});

test("a refused attribute doesn't block the rest", { skip: !url }, async () => {
  await synced();
  await pool.query("INSERT INTO value_map VALUES ('1203833601','Guest','Bogus') ON CONFLICT DO NOTHING");
  w.breeze[0] = bzPerson("42", { first: "Mary", last: "Smith", status: { value: "2", name: "Guest" }, birth: "5/6/1970",
    phones: [{ field_type: "phone", phone_number: "(616) 555-0199", phone_type: "mobile" }] });
  w.fail = (m, p) => null;
  const base = peopleFetch(w);
  const f = (async (u: any, init: any) => {
    if (init?.method === "PATCH" && String(init.body).includes("Bogus")) return new Response(JSON.stringify({ errors: [{ title: "Invalid membership" }] }), { status: 422 });
    return base(u, init);
  }) as any;
  await runPeople(pool, { fetchFn: f, sleep: async () => {} });
  assert.equal(w.pco.get("501").attributes.birthdate, "1970-05-06");
  assert.ok(w.pco.get("501").phone_numbers.some((p: any) => p.number === "(616) 555-0199"));
  assert.match((await q("SELECT message FROM people_errors WHERE breeze_id = '42'"))[0].message, /membership/);
});

test("Keep Planning Center as is only keeps the name; other bundled changes still apply", { skip: !url }, async () => {
  await synced();
  w.breeze[0] = bzPerson("42", { first: "Mary", last: "Jones", birth: "5/6/1970" });
  await runPeople(pool, deps());
  await discardHeld(pool, "42");
  await runPeople(pool, deps());
  assert.equal(w.pco.get("501").attributes.last_name, "Smith");
  assert.equal(w.pco.get("501").attributes.birthdate, "1970-05-06");
});

test("skip statuses work even when Status isn't mapped", { skip: !url }, async () => {
  await pool.query("INSERT INTO field_map VALUES ('1203833601','Status','skip')");
  w.breeze.push(bzPerson("45", { first: "Pat", last: "Lee", status: { value: "6", name: "Add to Newsletter" } }));
  await setSetting(pool, "people_skip_statuses", JSON.stringify(["Add to Newsletter"]));
  await runPeople(pool, deps());
  assert.deepEqual((await q("SELECT breeze_id FROM person_review ORDER BY 1")).map((x) => x.breeze_id), ["44"]);
});

test("a held create can be approved on its own", { skip: !url }, async () => {
  await setSetting(pool, "people_hold_people", "1");
  await runPeople(pool, deps());
  await resolveReview(pool, "44", { create: true }, deps());
  await start();
  assert.equal((await runPeople(pool, deps())).heldAll, true);
  assert.equal((await approveHeld(pool, "44", deps())).ok, true);
  assert.equal((await q("SELECT count(*)::int n FROM person_links WHERE breeze_id = '44'"))[0].n, 1);
  assert.equal(w.writes.filter((x) => x.method === "POST" && x.path === "/people/v2/people").length, 1);
});

test("a missing person isn't taken out of their household", { skip: !url }, async () => {
  const fam = [{ person_id: "42", family_id: "F1", role_name: "Head of Household" }, { person_id: "43", family_id: "F1", role_name: "Spouse" }];
  w.breeze[0] = bzPerson("42", { first: "Mary", last: "Smith", family: fam });
  w.breeze[1] = bzPerson("43", { first: "John", last: "Doe", family: fam });
  await synced();
  w.breeze = w.breeze.filter((p) => p.id !== "43");
  await runPeople(pool, deps());
  assert.ok(!w.writes.some((x) => x.method === "DELETE" && x.path.includes("household_memberships")));
});

test("many household removals at once hold the run", { skip: !url }, async () => {
  const fam = [{ person_id: "42", family_id: "F1", role_name: "Head of Household" }, { person_id: "43", family_id: "F1", role_name: "Spouse" }];
  w.breeze[0] = bzPerson("42", { first: "Mary", last: "Smith", family: fam });
  w.breeze[1] = bzPerson("43", { first: "John", last: "Doe", family: fam });
  await synced();
  await setSetting(pool, "people_hold_inactive", "1");
  w.breeze[0] = bzPerson("42", { first: "Mary", last: "Smith" });
  w.breeze[1] = bzPerson("43", { first: "John", last: "Doe" });
  const r = await runPeople(pool, deps());
  assert.equal(r.heldAll, true);
  assert.match((await q("SELECT value FROM settings WHERE key = 'people_held_reason'"))[0].value, /household/);
  assert.ok(!w.writes.some((x) => x.method === "DELETE"));
});

test("one household failure doesn't stop the others", { skip: !url }, async () => {
  const f1 = [{ person_id: "42", family_id: "F1", role_name: "Head of Household" }, { person_id: "43", family_id: "F1", role_name: "Spouse" }];
  const f2 = [{ person_id: "46", family_id: "F2", role_name: "Head of Household" }, { person_id: "47", family_id: "F2", role_name: "Spouse" }];
  w.breeze = [bzPerson("42", { first: "Mary", last: "Smith", family: f1 }), bzPerson("43", { first: "John", last: "Smith", family: f1 }),
    bzPerson("46", { first: "Ann", last: "Lee", family: f2 }), bzPerson("47", { first: "Bo", last: "Lee", family: f2 })];
  w.pco.set("506", pcoRecord("506", "Ann", "Lee", { remote: 46 }));
  w.pco.set("507", pcoRecord("507", "Bo", "Lee", { remote: 47 }));
  await runPeople(pool, deps());
  await start();
  let first = true;
  w.fail = (m, p) => (m === "POST" && p === "/people/v2/households" && first ? ((first = false), 422) : null);
  await runPeople(pool, deps());
  assert.equal(w.households.size, 1);
});
