import { strict as assert } from "node:assert";
import { test } from "node:test";
import { defaultFieldMap, defaultValueMap, desiredFor, FieldMap, ValueMap } from "./mapping";
import { parsePerson, listProfileFields } from "./breeze-people";
import { fixture, bzPerson } from "../testutil";
import type { BreezeField } from "./types";
import type { FetchFn } from "../types";

let fields: BreezeField[];
async function profile(): Promise<BreezeField[]> {
  if (!fields) fields = await listProfileFields({ subdomain: "x", apiKey: "k" },
    { fetchFn: (async () => new Response(fixture("people-breeze-profile.json"))) as unknown as FetchFn });
  return fields;
}
const target = (m: FieldMap[], name: string) => m.find((x: any) => x.breezeName === name)!.target;

test("defaults map the obvious fields and no custom ones", async () => {
  const m = defaultFieldMap(await profile());
  assert.equal(target(m, "Status"), "membership");
  assert.equal(target(m, "Gender"), "attr:gender");
  assert.equal(target(m, "Age"), "attr:birthdate");
  assert.equal(target(m, "Grade"), "attr:grade");
  assert.equal(target(m, "Email"), "emails");
  assert.equal(target(m, "Phone"), "phones");
  assert.equal(target(m, "Address"), "addresses");
  assert.equal(target(m, "Notes"), "skip");
  assert.equal(target(m, "Date Joined"), "skip");
  assert.ok(!m.some((x) => x.target.startsWith("custom:")));
});

test("default value map only maps values PCO is known to accept", async () => {
  const v = defaultValueMap(await profile(), ["Guest", "Member"]);
  assert.equal(v.get("1203833601")!.get("Member"), "Member");
  assert.equal(v.get("1203833601")!.get("Guest"), "Guest");
  assert.equal(v.get("1203833601")!.has("Wish To Join"), false);
  assert.equal(v.get("2025072114")!.get("Female"), "Female");
});

async function setup(extra: Partial<Record<string, string>> = {}) {
  const f = await profile();
  const maps = defaultFieldMap(f).map((m: any) => (extra[m.breezeName] ? { ...m, target: extra[m.breezeName]! } : m));
  return { maps, values: defaultValueMap(f, ["Guest", "Member"]) as ValueMap };
}

test("names, remote_id and status are always set", async () => {
  const { maps, values } = await setup();
  const d = desiredFor(parsePerson(bzPerson("42", { first: "Mary", last: "Smith", nick: "Molly" })), maps, values);
  assert.equal(d.attrs.first_name, "Mary");
  assert.equal(d.attrs.last_name, "Smith");
  assert.equal(d.attrs.nickname, "Molly");
  assert.equal(d.attrs.remote_id, 42);
  assert.equal(d.attrs.status, "active");
});

test("membership maps through value_map", async () => {
  const { maps, values } = await setup();
  assert.equal(desiredFor(parsePerson(bzPerson("1")), maps, values).attrs.membership, "Member");
});

test("unmapped pick-list value is left out with a warning", async () => {
  const { maps, values } = await setup();
  const d = desiredFor(parsePerson(bzPerson("1", { status: { value: "5", name: "Wish To Join" } })), maps, values);
  assert.equal("membership" in d.attrs, false);
  assert.deepEqual(d.warnings, ['Status "Wish To Join" has no Planning Center value chosen']);
});

test("empty pick-list value clears the PCO value", async () => {
  const { maps, values } = await setup();
  const d = desiredFor(parsePerson(bzPerson("1", { status: "" })), maps, values);
  assert.equal(d.attrs.membership, null);
});

test("skip fields contribute nothing", async () => {
  const { maps, values } = await setup();
  const d = desiredFor(parsePerson(bzPerson("1", { notes: "hello" })), maps, values);
  assert.ok(!JSON.stringify(d).includes("hello"));
});

test("custom target sets a field definition value", async () => {
  const { maps, values } = await setup({ Notes: "custom:555" });
  assert.deepEqual(desiredFor(parsePerson(bzPerson("1", { notes: "hello" })), maps, values).custom, { "555": "hello" });
});

test("dates normalise from Breeze's format", async () => {
  const { maps, values } = await setup();
  assert.equal(desiredFor(parsePerson(bzPerson("1", { birth: "4/2/1960" })), maps, values).attrs.birthdate, "1960-04-02");
  const bad = desiredFor(parsePerson(bzPerson("1", { birth: "sometime" })), maps, values);
  assert.equal("birthdate" in bad.attrs, false);
  assert.equal(bad.warnings.length, 1);
});

test("emails/phones/addresses pass through; a skipped kind is unmanaged (null)", async () => {
  const { maps, values } = await setup({ Phone: "skip" });
  const d = desiredFor(parsePerson(bzPerson("1")), maps, values);
  assert.deepEqual(d.emails, [{ address: "1@example.org", primary: true }]);
  assert.equal(d.phones, null);
  assert.equal(d.addresses!.length, 1);
});

test("the birthday is Breeze's birthdate, not its copy of another date field", async () => {
  const { maps, values } = await setup();
  assert.equal(desiredFor(parsePerson(bzPerson("1")), maps, values).attrs.birthdate, "1960-04-02");
});

test("no birthday in Breeze leaves Planning Center's alone", async () => {
  const { maps, values } = await setup();
  for (const birth of ["", "0000-00-00"]) {
    const d = desiredFor(parsePerson(bzPerson("1", { birth })), maps, values);
    assert.equal("birthdate" in d.attrs, false);
    assert.deepEqual(d.warnings, []);
  }
});

test("impossible dates are refused", async () => {
  const { maps, values } = await setup();
  const d = desiredFor(parsePerson(bzPerson("1", { birth: "13/45/2020" })), maps, values);
  assert.equal("birthdate" in d.attrs, false);
});
