import { strict as assert } from "node:assert";
import { test, before, beforeEach, after } from "node:test";
import { Pool } from "pg";
import { duplicatesView, findDuplicates, keepBoth, mergeProgress, startMerge, validPairs } from "./duplicates";
import { resetDb, configure, newPeopleWorld, peopleFetch, pcoRecord, PeopleWorld } from "../testutil";
import { setSetting } from "../settings";

const h = (id: string, name: string, ...m: string[]) => ({ id, name, members: m.map((x) => ({ id: x, name: x })) });
const ids = (r: ReturnType<typeof findDuplicates>) => ({ exact: r.exact.map((p) => [p.keep.id, p.dup.id]), possible: r.possible.map((p) => [p.keep.id, p.dup.id]) });

test("same name and everyone already in the other one is an exact duplicate; the fullest, then oldest, is kept", () => {
  assert.deepEqual(ids(findDuplicates([h("9", "Smith Household", "a", "b"), h("3", "The Smith Family", "a", "b"), h("5", "smith", "a", "b", "c")])),
    { exact: [["5", "3"], ["5", "9"]], possible: [] });
});

test("the very same people under another name is exact", () => {
  assert.deepEqual(ids(findDuplicates([h("1", "Smith", "a", "b"), h("2", "Jones", "a", "b")])).exact, [["1", "2"]]);
});

const n = (id: string, name: string, ...m: Array<[string, string]>) => ({ id, name, members: m.map(([x, y]) => ({ id: x, name: y })) });
test("the same names count as the same people, even with a second profile", () => {
  const a = n("1", "Gillen Household", ["1", "Donna Gillen"], ["2", "Craig Gillen"]);
  assert.deepEqual(ids(findDuplicates([a, n("2", "Gillen Household", ["3", "craig gillen"], ["1", "Donna Gillen"])])), { exact: [["1", "2"]], possible: [] });
  assert.deepEqual(ids(findDuplicates([a, n("2", "Gillen Household", ["3", "Craig Gillen"], ["4", "Donna Gillen"])])), { exact: [["1", "2"]], possible: [] });
  // One shared name alone could be a father and son.
  assert.deepEqual(ids(findDuplicates([a, n("2", "Gillen Household", ["3", "Craig Gillen"])])), { exact: [], possible: [["1", "2"]] });
});

test("same name with nobody in common is two families", () => {
  assert.deepEqual(ids(findDuplicates([h("1", "Smith", "a", "b"), h("2", "Smith", "c", "d")])), { exact: [], possible: [] });
});

test("a child in two homes is only ever a possible duplicate, and can be dismissed", () => {
  const two = [h("1", "Smith", "dad", "kid"), h("2", "Smith", "mum", "kid")];
  assert.deepEqual(ids(findDuplicates(two)), { exact: [], possible: [["1", "2"]] });
  assert.deepEqual(ids(findDuplicates(two, new Set(["1:2"]))), { exact: [], possible: [] });
  assert.deepEqual(ids(findDuplicates([h("1", "Smith", "dad", "kid"), h("2", "Jones", "mum", "kid")])), { exact: [], possible: [] });
});

test("merge requests never remove a household that is also kept", () => {
  assert.equal(validPairs([{ keep: "1", dup: "2" }, { keep: "1", dup: "3" }]), true);
  for (const bad of [[], [{ keep: "1", dup: "1" }], [{ keep: "1", dup: "2" }, { keep: "2", dup: "3" }], [{ keep: "1", dup: "2" }, { keep: "3", dup: "2" }], [{ keep: "1", dup: "x/y" }]])
    assert.equal(validPairs(bad), false);
});

const url = process.env.TEST_DATABASE_URL;
const pool = new Pool({ connectionString: url });
let w: PeopleWorld;
const deps = () => ({ fetchFn: peopleFetch(w), sleep: async () => {} });
before(async () => { if (url) await resetDb(pool); });
after(async () => { await pool.end(); });
beforeEach(async () => {
  if (!url) return;
  await resetDb(pool);
  await configure(pool);
  await setSetting(pool, "people_syncing", "on");
  w = newPeopleWorld([], [pcoRecord("501", "Mary", "Smith", {}), pcoRecord("502", "John", "Smith", {}), pcoRecord("503", "Kid", "Smith", {})]);
  w.households.set("7", { name: "Smith Household", members: ["501", "502"], primary: "501" });
  w.households.set("8", { name: "Smith Household", members: ["501", "503"], primary: "501", roles: { "503": "child_or_dependent" } });
});

test("merging moves everyone, keeps their role, deletes the duplicate and repoints the sync", { skip: !url }, async () => {
  await pool.query("INSERT INTO family_links VALUES ('F1','8','[\"501\",\"503\"]','501')");
  const v = await duplicatesView(pool, deps());
  assert.deepEqual(ids(v), { exact: [], possible: [["7", "8"]] });
  assert.deepEqual(v.possible[0].dup.members.map((m) => m.name), ["Mary Smith", "Kid Smith"]);
  const r = await startMerge(pool, [{ keep: "7", dup: "8" }], deps());
  await r.done;
  assert.deepEqual(mergeProgress(), { running: false, total: 1, merged: 1, extras: [], problems: [], error: "" });
  assert.deepEqual([...w.households.keys()], ["7"]);
  assert.deepEqual(w.households.get("7")!.members, ["501", "502", "503"]);
  assert.equal(w.households.get("7")!.roles!["503"], "child_or_dependent");
  assert.equal((await pool.query("SELECT pco_household_id FROM family_links")).rows[0].pco_household_id, "7");
});

test("nothing is deleted when someone couldn't be moved", { skip: !url }, async () => {
  const ok = peopleFetch(w);
  const lose = (async (u: any, o: any) => (o?.method === "POST" && String(u).includes("household_memberships") ? new Response("{}", { status: 201 }) : ok(u, o))) as typeof ok;
  await (await startMerge(pool, [{ keep: "7", dup: "8" }], { ...deps(), fetchFn: lose })).done;
  assert.match(mergeProgress()!.problems[0], /left in place/);
  assert.equal(w.households.size, 2);
});

test("households that no longer share anyone are left alone; off means no writes; dismissed pairs stay away", { skip: !url }, async () => {
  w.households.get("8")!.members = ["503"];
  await (await startMerge(pool, [{ keep: "7", dup: "8" }], deps())).done;
  assert.equal(w.households.size, 2);
  w.households.get("8")!.members = ["501", "503"];
  await keepBoth(pool, "8", "7");
  assert.deepEqual(ids(await duplicatesView(pool, deps())), { exact: [], possible: [] });
  await setSetting(pool, "people_syncing", "off");
  assert.equal((await startMerge(pool, [{ keep: "7", dup: "8" }], deps())).ok, false);
});

test("someone with two profiles is in the merged household once, as the profile the sync uses", { skip: !url }, async () => {
  for (const linked of ["502", "504"]) {
    w.pco.set("504", pcoRecord("504", "John", "Smith", {}));
    w.households.clear();
    w.households.set("7", { name: "Smith Household", members: ["501", "502"], primary: "502", roles: { "501": "parent_guardian", "502": "parent_guardian" } });
    w.households.set("8", { name: "Smith Household", members: ["501", "504"], primary: "501" });
    await pool.query("DELETE FROM person_links");
    await pool.query("INSERT INTO person_links (breeze_id, pco_id, sent) VALUES ('1', $1, '{}')", [linked]);
    await (await startMerge(pool, [{ keep: "7", dup: "8" }], deps())).done;
    assert.deepEqual(mergeProgress()!.problems, []);
    assert.deepEqual(w.households.get("7")!.members.sort(), ["501", linked]);
    assert.equal(w.households.get("7")!.primary, linked);
    assert.deepEqual(mergeProgress()!.extras, [{ id: linked === "502" ? "504" : "502", name: "John Smith" }]);
    assert.equal(w.households.size, 1);
  }
});

test("two people of the same name who are both in Breeze are both kept", { skip: !url }, async () => {
  w.pco.set("504", pcoRecord("504", "John", "Smith", {}));
  w.households.get("8")!.members = ["501", "504"];
  await pool.query("INSERT INTO person_links (breeze_id, pco_id, sent) VALUES ('1','502','{}'), ('2','504','{}')");
  await (await startMerge(pool, [{ keep: "7", dup: "8" }], deps())).done;
  assert.deepEqual(w.households.get("7")!.members, ["501", "502", "504"]);
});
