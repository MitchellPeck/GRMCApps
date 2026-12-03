import { strict as assert } from "node:assert";
import { test, before, beforeEach, after } from "node:test";
import { Pool } from "pg";
import { runPeople } from "./run-people";
import { birthdayView, Kind, startUpdate, updateProgress } from "./everyone";
import { groupsView, saveGroups, validGroups } from "./groups";
import { GroupRules, groupOf } from "./mapping";
import { parsePerson } from "./breeze-people";
import { resetDb, configure, bzPerson, newPeopleWorld, peopleFetch, pcoRecord, PeopleWorld } from "../testutil";
import { setSetting } from "../settings";

const url = process.env.TEST_DATABASE_URL;
const pool = new Pool({ connectionString: url });
let w: PeopleWorld;
const deps = () => ({ fetchFn: peopleFetch(w), sleep: async () => {} });
const attr = (id: string, k: string) => w.pco.get(id).attributes[k];
const fam = [{ person_id: "42", family_id: "F1", role_name: "Head of Household" }, { person_id: "43", family_id: "F1", role_name: "Child" }];
const rules: GroupRules = { rules: [{ field: "family_role", value: "child", group: "child" }], otherwise: "adult" };

before(async () => { if (url) await resetDb(pool); });
after(async () => { await pool.end(); });
beforeEach(async () => {
  if (!url) return;
  await resetDb(pool);
  await configure(pool);
  w = newPeopleWorld(
    [bzPerson("42", { first: "Mary", family: fam }), bzPerson("43", { first: "Kid", family: fam, birth: "2018-03-04" }), bzPerson("44", { first: "Ann", birth: "" })],
    [pcoRecord("501", "Mary", "Smith", { remote: 42, attrs: { child: true, birthdate: "1960-04-02" } }),
     pcoRecord("502", "Kid", "Smith", { remote: 43, attrs: { child: false } }),
     pcoRecord("503", "Ann", "Smith", { remote: 44, attrs: { child: false, birthdate: "1950-01-01" } })]
  );
  w.households.set("7", { name: "Smith", members: ["501", "502"], primary: "501" });
  await runPeople(pool, deps());
  await setSetting(pool, "people_syncing", "on");
});
const go = async (kind: Kind) => {
  const r = await startUpdate(pool, kind, deps());
  assert.equal(r.ok, true, r.error);
  await r.done;
  return updateProgress()[kind]!;
};

test("rules: first match decides; ticked boxes and 'anything filled in' work", () => {
  const p = parsePerson(bzPerson("1", { details: { box: [{ value: "1", name: "Yes" }, { value: "2", name: "Nursery" }], boxes: { "0": { value: "1", name: "Yes" } }, t: "x" } }));
  const g = (field: string, value: string): GroupRules => ({ rules: [{ field, value, group: "child" }, { field: "t", value: "x", group: "adult" }], otherwise: "leave" });
  assert.equal(groupOf(p, g("box", "yes")), "child");
  assert.equal(groupOf(p, g("box", "Nursery")), "child");
  assert.equal(groupOf(p, g("boxes", "Yes")), "child");
  assert.equal(groupOf(p, g("t", "")), "child");
  assert.equal(groupOf(p, g("box", "Nurse")), "adult");
  assert.equal(groupOf(p, { rules: [], otherwise: "leave" }), "leave");
  assert.equal(validGroups(rules), true);
  assert.equal(validGroups({ rules: [{ field: "x", value: "y", group: "baby" }], otherwise: "adult" }), false);
});

test("child: sets adult/child on people and in their household", { skip: !url }, async () => {
  const v = await groupsView(pool, deps());
  assert.equal(v.saved, false);
  assert.deepEqual(v.counts, { child: 1, adult: 2, leave: 0 });
  assert.equal((await startUpdate(pool, "child", deps())).ok, false);
  await saveGroups(pool, rules);
  const p = await go("child");
  assert.deepEqual([attr("501", "child"), attr("502", "child"), attr("503", "child")], [false, true, false]);
  assert.deepEqual(w.households.get("7")!.roles, { "502": "child_or_dependent" });
  assert.deepEqual([p.updated, p.already, p.roles], [2, 1, 1]);
});

test("child: later changes follow with the regular sync, household role included", { skip: !url }, async () => {
  await saveGroups(pool, rules);
  await go("child");
  await runPeople(pool, deps());
  const grown = [fam[0], { ...fam[1], role_name: "Adult" }];
  w.breeze = [bzPerson("42", { first: "Mary", family: grown }), bzPerson("43", { first: "Kid", family: grown, birth: "2018-03-04" }), w.breeze[2]];
  await runPeople(pool, deps());
  assert.equal(attr("502", "child"), false);
  assert.equal(w.households.get("7")!.roles!["502"], "adult");
});

test("without saved rules the sync never touches child", { skip: !url }, async () => {
  await runPeople(pool, deps());
  assert.ok(!w.writes.some((x) => "child" in (x.body?.data?.attributes ?? {})));
});

test("birthdays: wrong ones are replaced, and people without one in Breeze get back what they had", { skip: !url }, async () => {
  // What the bug left behind: Date Added written as everyone's birthday.
  for (const [bid, pid, was] of [["42", "501", "1960-04-02"], ["43", "502", null], ["44", "503", "1950-01-01"]]) {
    w.pco.get(pid!).attributes.birthdate = "2026-09-30";
    await pool.query("UPDATE person_links SET sent = jsonb_set(sent, '{attrs,birthdate}', '\"2026-09-30\"') WHERE breeze_id = $1", [bid]);
    await pool.query("INSERT INTO people_changes (breeze_id, name, what, from_value, to_value) VALUES ($1,'x','birthdate',$2,'2026-09-30')", [bid, was]);
  }
  assert.deepEqual([(await birthdayView(pool, deps())).count, (await birthdayView(pool, deps())).examples[0].birthday], [2, "2018-03-04"]);
  await go("birthdate");
  assert.deepEqual(["501", "502", "503"].map((id) => attr(id, "birthdate")), ["1960-04-02", "2018-03-04", "1950-01-01"]);
  assert.equal((await go("birthdate")).updated, 0);
  await runPeople(pool, deps());
  assert.equal(attr("503", "birthdate"), "1950-01-01");
});

test("birthdays: one corrected by hand in Planning Center isn't undone", { skip: !url }, async () => {
  await pool.query("INSERT INTO people_changes (breeze_id, name, what, from_value, to_value) VALUES ('44','x','birthdate',NULL,'2026-09-30')");
  await pool.query("UPDATE person_links SET sent = jsonb_set(sent, '{attrs,birthdate}', '\"2026-09-30\"') WHERE breeze_id = '44'");
  await go("birthdate");
  assert.equal(attr("503", "birthdate"), "1950-01-01");
});

test("birthdays: refuses when Breeze gave none, or the read is from an older version", { skip: !url }, async () => {
  w.breeze = w.breeze.map((b) => ({ ...b, details: { ...b.details, birthdate: "" } }));
  await runPeople(pool, deps());
  assert.match((await startUpdate(pool, "birthdate", deps())).error!, /no birthdays/);
  await pool.query("UPDATE people_snapshot SET data = data #- '{fields,family_role}'");
  assert.match((await startUpdate(pool, "birthdate", deps())).error!, /Sync now/);
});
