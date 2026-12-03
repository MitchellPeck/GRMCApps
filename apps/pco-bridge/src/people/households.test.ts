import { strict as assert } from "node:assert";
import { test, before, beforeEach, after } from "node:test";
import { Pool } from "pg";
import { planHouseholds, FamilyLink } from "./households";
import { runPeople, resolveReview } from "./run-people";
import type { BreezePerson } from "./types";
import { resetDb, configure, bzPerson, newPeopleWorld, peopleFetch, pcoRecord } from "../testutil";
import { setSetting } from "../settings";

const p = (id: string, last: string, familyId: string | null, role: BreezePerson["familyRole"]): BreezePerson => ({
  breezeId: id, firstName: "X" + id, lastName: last, nickname: "", middleName: "", familyId, familyRole: role, fields: {}, emails: [], phones: [], addresses: [],
});
const links = (pairs: Array<[string, string]>) => new Map(pairs);
const none = new Map<string, FamilyLink>();

test("new family of two creates one household with the head as primary", () => {
  const ops = planHouseholds([p("1", "Smith", "F1", "spouse"), p("2", "Smith", "F1", "head")], links([["1", "a"], ["2", "b"]]), none, new Map());
  assert.deepEqual(ops, [{ kind: "create", familyId: "F1", name: "Smith Household", memberPcoIds: ["a", "b"], primaryPcoId: "b" }]);
});

test("existing shared PCO household is adopted, no writes", () => {
  const ops = planHouseholds([p("1", "Smith", "F1", "head"), p("2", "Smith", "F1", "spouse")], links([["1", "a"], ["2", "b"]]), none,
    new Map([["a", ["H1", "H9"]], ["b", ["H1"]]]));
  assert.deepEqual(ops, [{ kind: "adopt", familyId: "F1", householdId: "H1", members: ["a", "b"] }]);
});

test("a household holding only part of the family is adopted and completed, not duplicated", () => {
  const ops = planHouseholds([p("1", "S", "F1", "head"), p("2", "S", "F1", "spouse"), p("3", "S", "F1", "child")],
    links([["1", "a"], ["2", "b"], ["3", "c"]]), none, new Map([["a", ["8", "9"]], ["b", ["8"]]]));
  assert.deepEqual(ops, [
    { kind: "adopt", familyId: "F1", householdId: "8", members: ["a", "b"] },
    { kind: "add", familyId: "F1", householdId: "8", pcoId: "c" },
  ]);
});

test("a household with just one of the family in it, and nobody else, is completed", () => {
  const people = [p("1", "S", "F1", "head"), p("2", "S", "F1", "spouse")], l = links([["1", "a"], ["2", "b"]]);
  assert.deepEqual(planHouseholds(people, l, none, new Map([["a", ["8"]]])).map((o) => o.kind), ["adopt", "add"]);
  assert.deepEqual(planHouseholds(people, l, none, new Map([["a", ["8"]], ["z", ["8"]]])).map((o) => o.kind), ["create"]);
});

test("a family Breeze gave a new id doesn't adopt the household it is being taken out of", () => {
  const fams = new Map<string, FamilyLink>([["F1", { householdId: "8", sentMembers: ["a", "b"], sentPrimary: "a" }]]);
  const ops = planHouseholds([p("1", "S", "F2", "head"), p("2", "S", "F2", "spouse")], links([["1", "a"], ["2", "b"]]), fams, new Map([["a", ["8"]], ["b", ["8"]]]));
  assert.deepEqual(ops.map((o) => o.kind), ["remove", "remove", "create"]);
});

test("moving a person removes and adds", () => {
  const fams = new Map<string, FamilyLink>([
    ["F1", { householdId: "H1", sentMembers: ["a", "b", "c"], sentPrimary: "a" }],
    ["F2", { householdId: "H2", sentMembers: ["d", "e"], sentPrimary: "d" }],
  ]);
  const people = [p("1", "S", "F1", "head"), p("2", "S", "F1", "spouse"), p("3", "S", "F2", "child"), p("4", "J", "F2", "head"), p("5", "J", "F2", "spouse")];
  const ops = planHouseholds(people, links([["1", "a"], ["2", "b"], ["3", "c"], ["4", "d"], ["5", "e"]]), fams, new Map());
  assert.deepEqual(ops, [
    { kind: "remove", familyId: "F1", householdId: "H1", pcoId: "c" },
    { kind: "add", familyId: "F2", householdId: "H2", pcoId: "c" },
  ]);
});

test("PCO-only household member is never removed", () => {
  // "z" is in the PCO household but was never sent by the helper.
  const fams = new Map<string, FamilyLink>([["F1", { householdId: "H1", sentMembers: ["a", "b"], sentPrimary: "a" }]]);
  const ops = planHouseholds([p("1", "S", "F1", "head"), p("2", "S", "F1", "spouse")], links([["1", "a"], ["2", "b"]]), fams, new Map([["z", ["H1"]]]));
  assert.deepEqual(ops, []);
});

test("single-member family gets no household", () => {
  assert.deepEqual(planHouseholds([p("1", "S", "F1", "head")], links([["1", "a"]]), none, new Map()), []);
});

test("primary follows Breeze's head", () => {
  const fams = new Map<string, FamilyLink>([["F1", { householdId: "H1", sentMembers: ["a", "b"], sentPrimary: "a" }]]);
  const ops = planHouseholds([p("1", "S", "F1", "spouse"), p("2", "S", "F1", "head")], links([["1", "a"], ["2", "b"]]), fams, new Map());
  assert.deepEqual(ops, [{ kind: "primary", familyId: "F1", householdId: "H1", pcoId: "b" }]);
});

// Through the run.
const url = process.env.TEST_DATABASE_URL;
const pool = new Pool({ connectionString: url });
before(async () => { if (url) await resetDb(pool); });
beforeEach(async () => { if (url) { await resetDb(pool); await configure(pool); } });
after(async () => { await pool.end(); });

test("a synced run creates the household and a second run changes nothing", { skip: !url }, async () => {
  const fam = [{ person_id: "42", family_id: "F1", role_name: "Head of Household" }, { person_id: "43", family_id: "F1", role_name: "Spouse" }];
  const w = newPeopleWorld([bzPerson("42", { first: "Mary", last: "Smith", family: fam }), bzPerson("43", { first: "John", last: "Smith", family: fam })],
    [pcoRecord("501", "Mary", "Smith", { remote: 42 }), pcoRecord("502", "John", "Smith", { remote: 43 })]);
  const deps = { fetchFn: peopleFetch(w), sleep: async () => {} };
  await runPeople(pool, deps);
  await setSetting(pool, "people_syncing", "on");
  await runPeople(pool, deps);
  assert.deepEqual([...w.households.values()], [{ name: "Smith Household", members: ["501", "502"], primary: "501" }]);
  w.writes.length = 0;
  await runPeople(pool, deps);
  assert.equal(w.writes.length, 0);
});
