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
  assert.deepEqual(v.counts, { child: 1, adult: 2, other: 0, leave: 0 });
  assert.equal((await startUpdate(pool, "child", deps())).ok, false);
  await saveGroups(pool, rules);
  const p = await go("child");
  assert.deepEqual([attr("501", "child"), attr("502", "child"), attr("503", "child")], [false, true, false]);
  assert.deepEqual(w.households.get("7")!.roles, { "501": "parent_guardian", "502": "child_or_dependent" });
  assert.deepEqual([p.updated, p.already, p.roles], [2, 1, 2]);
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

test("rules can use age, names and contact details", () => {
  const year = new Date().getUTCFullYear();
  const g = (field: string, value: string): GroupRules => ({ rules: [{ field, value, group: "other" }], otherwise: "leave" });
  const kid = parsePerson(bzPerson("1", { birth: `${year - 10}-01-01` })), old = parsePerson(bzPerson("2", { birth: "1960-04-02" })), none = parsePerson(bzPerson("3", { birth: "" }));
  assert.deepEqual([kid, old, none].map((p) => groupOf(p, g("birthdate", "Under 18"))), ["other", "leave", "leave"]);
  assert.deepEqual([kid, old, none].map((p) => groupOf(p, g("birthdate", "18 or older"))), ["leave", "other", "leave"]);
  assert.equal(groupOf(old, g("birthdate", "18+")), "other");
  assert.equal(groupOf(old, g("email", "2@example.org")), "other");
  assert.equal(groupOf(old, g("phone", "")), "other");
  assert.equal(validGroups(g("email", "")), true);
});

test("every Breeze field can be used in a rule", { skip: !url }, async () => {
  const names = (await groupsView(pool, deps())).fields.map((f) => f.name);
  for (const n of ["Name", "Family role", "Age", "Status", "Notes", "Phone", "Email", "Address", "Grade", "Opt Out of Printed Directory"]) assert.ok(names.includes(n), n);
});

test("adults listed as other adults become household adults; other adults stay when a rule says so", { skip: !url }, async () => {
  w.households.set("8", { name: "Ann", members: ["503"], primary: "503", roles: { "503": "other_adult" } });
  w.households.get("7")!.roles = { "501": "other_adult", "502": "child_or_dependent" };
  await saveGroups(pool, rules);
  await go("child");
  assert.equal(w.households.get("7")!.roles!["501"], "parent_guardian"); // a child lives there
  assert.equal(w.households.get("8")!.roles!["503"], "adult");
  assert.equal((await go("child")).roles, 0);
  await runPeople(pool, deps()); // matches the household
  w.writes.length = 0;
  await runPeople(pool, deps()); // sets its primary contact
  assert.deepEqual(w.writes.map((x) => x.path), ["/people/v2/households/7"]);
  w.writes.length = 0;
  await runPeople(pool, deps());
  assert.equal(w.writes.length, 0);

  await saveGroups(pool, { rules: [...rules.rules, { field: "name", value: "Mary Smith", group: "other" }], otherwise: "adult" });
  await runPeople(pool, deps()); // the regular sync follows a rule change too
  assert.equal(w.households.get("7")!.roles!["501"], "other_adult");
  assert.equal(attr("501", "child"), false);
  assert.ok(!w.writes.some((x) => /\/people\/\d+$/.test(x.path) && "household_role" in (x.body?.data?.attributes ?? {})));
});

test("a refused household role is reported and tried again", { skip: !url }, async () => {
  await saveGroups(pool, rules);
  await go("child");
  await runPeople(pool, deps());
  await saveGroups(pool, { rules: [...rules.rules, { field: "name", value: "Mary Smith", group: "other" }], otherwise: "adult" });
  const ok = peopleFetch(w);
  const refuse = (async (u: any, o: any) => (o?.method === "PATCH" && String(u).includes("household_memberships/")
    ? new Response(JSON.stringify({ errors: [{ title: "no" }] }), { status: 422 }) : ok(u, o))) as typeof ok;
  await runPeople(pool, { ...deps(), fetchFn: refuse });
  assert.match((await pool.query("SELECT message FROM people_errors WHERE breeze_id = 'family:F1'")).rows[0].message, /Household role/);
  await runPeople(pool, deps());
  assert.equal(w.households.get("7")!.roles!["501"], "other_adult");
  assert.equal((await pool.query("SELECT 1 FROM people_errors")).rows.length, 0);
});

test("a grown-up is made primary contact rather than a child when Breeze has no family roles", { skip: !url }, async () => {
  const none = fam.map((f) => ({ ...f, role_name: "Unassigned" }));
  w.breeze = [bzPerson("43", { first: "Kid", family: none, birth: `${new Date().getUTCFullYear() - 8}-01-01` }), bzPerson("42", { first: "Mary", family: none }), w.breeze[2]];
  w.households.clear();
  await saveGroups(pool, { rules: [{ field: "birthdate", value: "Under 18", group: "child" }], otherwise: "adult" });
  await runPeople(pool, deps());
  const [h] = [...w.households.values()];
  assert.equal(h.primary, "501");
  assert.deepEqual(h.roles, { "501": "parent_guardian", "502": "child_or_dependent" });
});
