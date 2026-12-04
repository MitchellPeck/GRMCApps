import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setHouseholdRoles } from "./pco-people";
import type { Group } from "./mapping";
import { newPeopleWorld, pcoRecord, peopleFetch, placeRole } from "../testutil";

const recorded: string[] = JSON.parse(readFileSync(join(__dirname, "..", "..", "src", "fixtures", "people-pco-roles.json"), "utf8")).tests;
const parse = (line: string) => Object.fromEntries([.../\[([^\]]*)\]$/.exec(line)![1].matchAll(/(\w)=(\w+)/g)].map((m) => [m[1], m[2]]));

test("the stand-in answers every recorded role change as Planning Center did", () => {
  let now: Record<string, string> = {}, checked = 0;
  for (const line of recorded) {
    const m = /^ +(?:(\w) -> (\w+)|add (\w) as (\w+|\(no role\))): (\d+)/.exec(line);
    if (m) {
      const r = placeRole(now, m[1] ?? m[3], (m[2] ?? m[4]).replace("(no role)", "adult"));
      assert.equal(typeof r === "string" ? "422" : "ok", m[5] === "422" ? "422" : "ok", line);
      if (typeof r !== "string") assert.deepEqual(r, parse(line), line);
      else assert.ok(line.includes(r), `${line} / ${r}`);
      checked++;
    }
    if (/\]$/.test(line)) now = parse(line);
  }
  assert.ok(checked >= 20);
});

async function after(start: Record<string, string>, groups: Record<string, Group>) {
  const w = newPeopleWorld([], Object.keys(start).map((id) => pcoRecord(id, "P" + id, "S", { attrs: { child: groups[id] ? groups[id] === "child" : start[id] === "child_or_dependent" } })));
  w.households.set("7", { name: "S", members: Object.keys(start), primary: "1", roles: { ...start } });
  const run = () => setHouseholdRoles({ appId: "a", secret: "b" } as any, "7", new Map(Object.entries(groups)), { fetchFn: peopleFetch(w), sleep: async () => {} });
  await run();
  assert.equal(await run(), 0, "a second run changes nothing");
  return w.households.get("7")!.roles;
}
const [A, P, O, C] = ["adult", "parent_guardian", "other_adult", "child_or_dependent"];

test("no child at home: adults are plain adults, whatever mix they were left in", async () => {
  for (const start of [{ "1": P, "2": O }, { "1": O, "2": P }, { "1": A, "2": A }])
    assert.deepEqual(await after(start, { "1": "adult", "2": "adult" }), { "1": A, "2": A });
  assert.deepEqual(await after({ "1": O, "2": O, "3": P, "4": O }, { "1": "adult", "2": "adult", "3": "adult", "4": "adult" }), { "1": A, "2": A, "3": A, "4": A });
  assert.deepEqual(await after({ "1": P, "2": O }, { "1": "adult" }), { "1": P, "2": O }); // the other one isn't ours to change
});

test("a child at home: adults are parents/guardians, and a rule can make someone another adult", async () => {
  assert.deepEqual(await after({ "1": O, "2": P, "3": C }, { "1": "adult", "2": "adult", "3": "child" }), { "1": P, "2": P, "3": C });
  assert.deepEqual(await after({ "1": P, "2": P, "3": P }, { "1": "adult", "2": "other", "3": "child" }), { "1": P, "2": O, "3": C });
});

test("the last child growing up turns the home into adults", async () => {
  assert.deepEqual(await after({ "1": P, "2": P, "3": C }, { "1": "adult", "2": "adult", "3": "adult" }), { "1": A, "2": A, "3": A });
});

test("no child at home with another adult by rule: the others are parents/guardians, the only mix allowed", async () => {
  assert.deepEqual(await after({ "1": A, "2": A, "3": A }, { "1": "adult", "2": "adult", "3": "other" }), { "1": P, "2": P, "3": O });
  assert.deepEqual(await after({ "1": P, "2": O }, { "1": "other", "2": "other" }), { "1": A, "2": A });
});
