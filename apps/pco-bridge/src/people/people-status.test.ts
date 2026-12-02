import { strict as assert } from "node:assert";
import { test, before, beforeEach, after } from "node:test";
import { Pool } from "pg";
import { peopleStatus } from "./people-status";
import { runPeople } from "./run-people";
import { resetDb, configure, bzPerson, newPeopleWorld, peopleFetch, pcoRecord } from "../testutil";
import { setSetting } from "../settings";

const url = process.env.TEST_DATABASE_URL;
const pool = new Pool({ connectionString: url });
before(async () => { if (url) await resetDb(pool); });
beforeEach(async () => { if (url) { await resetDb(pool); await configure(pool); } });
after(async () => { await pool.end(); });

test("status before start shows review lists and syncing off", { skip: !url }, async () => {
  const w = newPeopleWorld(
    [bzPerson("42", { first: "Mary", last: "Smith" }), bzPerson("44", { first: "Jon", last: "Brown", emails: [{ address: "jon@x.org", is_primary: "1" }] }), bzPerson("45", { first: "Pat", last: "Lee" })],
    [pcoRecord("501", "Mary", "Smith", { remote: 42 }), pcoRecord("503", "Jonathan", "Brown", { emails: [{ id: "e", address: "jon@x.org", primary: true }] })]
  );
  await runPeople(pool, { fetchFn: peopleFetch(w), sleep: async () => {} });
  const s = await peopleStatus(pool);
  assert.equal(s.syncing, false);
  assert.deepEqual(s.counts, { breeze: 3, linked: 1, review: 2 });
  const jon = s.needsLook.find((n: any) => n.breezeId === "44")!;
  assert.equal(jon.breeze.name, "Jon Brown");
  assert.deepEqual(jon.breeze.emails, ["jon@x.org"]);
  assert.equal(jon.candidates[0].name, "Jonathan Brown");
  assert.equal(jon.candidates[0].url, "https://people.planningcenteronline.com/people/AC503");
  assert.equal(s.needsLook.find((n: any) => n.breezeId === "45")!.candidates.length, 0);
  assert.equal(s.lastRun!.ok, true);
});

test("held changes carry a readable summary; a whole-run hold shows its reason", { skip: !url }, async () => {
  await pool.query(`INSERT INTO people_snapshot VALUES ('42', $1)`, [JSON.stringify({ firstName: "Mary", lastName: "Jones" })]);
  await pool.query(`INSERT INTO people_held (breeze_id, reason, ops) VALUES ('42','name change',$1)`,
    [JSON.stringify([{ kind: "patch", attrs: { last_name: "Jones" } }, { kind: "add", sub: "emails", value: { address: "a@b.co", primary: true } }])]);
  await pool.query("INSERT INTO people_runs (finished_at, ok, held_all, error) VALUES (now(), true, true, '')");
  await setSetting(pool, "people_held_reason", "61 people would change at once");
  const s = await peopleStatus(pool);
  assert.deepEqual(s.held, [{ breezeId: "42", name: "Mary Jones", reason: "name change", summary: ['last_name → "Jones"', "emails added: a@b.co"] }]);
  assert.equal(s.heldAll, "61 people would change at once");
});

test("errors, recent changes and warnings are listed", { skip: !url }, async () => {
  await pool.query(`INSERT INTO people_snapshot VALUES ('42', $1)`, [JSON.stringify({ firstName: "Mary", lastName: "Smith" })]);
  await pool.query("INSERT INTO people_errors (breeze_id, message) VALUES ('42', 'Planning Center refused (422): Invalid')");
  await pool.query("INSERT INTO people_changes (breeze_id, name, what, from_value, to_value) VALUES ('42','Mary Smith','membership','Guest','Member')");
  await setSetting(pool, "people_warnings", JSON.stringify(['Status "Wish To Join" has no Planning Center value chosen (3 people)']));
  const s = await peopleStatus(pool);
  assert.deepEqual(s.errors.map((e) => [e.name, e.message]), [["Mary Smith", "Planning Center refused (422): Invalid"]]);
  assert.equal(s.recent[0].what, "membership");
  assert.deepEqual(s.warnings, ['Status "Wish To Join" has no Planning Center value chosen (3 people)']);
});

test("status never includes keys", { skip: !url }, async () => {
  await setSetting(pool, "pco_secret", "TOPSECRET");
  assert.ok(!JSON.stringify(await peopleStatus(pool)).includes("TOPSECRET"));
});
