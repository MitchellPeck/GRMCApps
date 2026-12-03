import { strict as assert } from "node:assert";
import { test } from "node:test";
import { listPeople, getPerson, listProfileFields, parsePerson } from "./breeze-people";
import { fixture, bzPerson } from "../testutil";
import type { FetchFn } from "../types";

const cfg = { subdomain: "grmc", apiKey: "SECRET-KEY" };

const pages = (all: any[], size = 500) => {
  const seen: string[] = [];
  const f = (async (u: any) => {
    seen.push(String(u));
    const q = new URL(String(u)).searchParams;
    const off = Number(q.get("offset") ?? 0), lim = Number(q.get("limit"));
    return new Response(JSON.stringify(all.slice(off, off + lim)));
  }) as unknown as FetchFn;
  return { f, seen, size };
};

test("listPeople reads all pages", async () => {
  const all = Array.from({ length: 1003 }, (_, i) => bzPerson(String(10000 + i)));
  const { f, seen } = pages(all);
  const sleeps: number[] = [];
  const out = await listPeople(cfg, { fetchFn: f, sleep: async (ms: number) => { sleeps.push(ms); } });
  assert.equal(out.length, 1003);
  assert.equal(seen.length, 3);
  assert.ok(seen.every((u) => /details=1/.test(u) && /limit=500/.test(u)));
  assert.ok(sleeps.length >= 2 && sleeps.every((ms) => ms >= 3500));
});

test("a failed later page fails the whole read", async () => {
  let n = 0;
  const f = (async () => (++n === 2 ? new Response("x", { status: 500 }) : new Response(JSON.stringify(Array.from({ length: 500 }, (_, i) => bzPerson(String(i))))))) as unknown as FetchFn;
  await assert.rejects(listPeople(cfg, { fetchFn: f, sleep: async () => {} }), /500/);
});

test("a non-array page fails", async () => {
  const f = (async () => new Response(JSON.stringify({ error: "x" }))) as unknown as FetchFn;
  await assert.rejects(listPeople(cfg, { fetchFn: f, sleep: async () => {} }), /unexpected/);
});

test("a person without an id fails", async () => {
  const f = (async () => new Response(JSON.stringify([{ first_name: "x", details: {} }]))) as unknown as FetchFn;
  await assert.rejects(listPeople(cfg, { fetchFn: f, sleep: async () => {} }), /without an id/);
});

test("emails, phones and addresses come out normalised", () => {
  const p = parsePerson(bzPerson("42", { nick: "Molly" }));
  assert.equal(p.breezeId, "42");
  assert.equal(p.nickname, "Molly");
  assert.deepEqual(p.emails, [{ address: "42@example.org", primary: true }]);
  assert.deepEqual(p.phones, [{ number: "(616) 555-0101", kind: "mobile", primary: true }]);
  assert.deepEqual(p.addresses, [{ street: "1 Main St", city: "Marietta", state: "GA", zip: "30062", kind: "home", primary: true }]);
  assert.equal(p.fields["1203833601"], "Member");
  assert.equal(p.fields.birthdate, "1960-04-02");
  assert.equal(p.fields["2025072037"], "");
});

test("family role and id come from the person's own family row", () => {
  const fam = [
    { person_id: "7", family_id: "900", role_name: "Spouse", details: {} },
    { person_id: "42", family_id: "900", role_name: "Head of Household", details: {} },
  ];
  const p = parsePerson(bzPerson("42", { family: fam }));
  assert.equal(p.familyId, "900");
  assert.equal(p.familyRole, "head");
  assert.equal(parsePerson(bzPerson("7", { family: fam })).familyRole, "spouse");
  assert.equal(parsePerson(bzPerson("8")).familyId, null);
});

test("getPerson returns null for an unknown id", async () => {
  const f = (async () => new Response(JSON.stringify([]))) as unknown as FetchFn;
  assert.equal(await getPerson(cfg, "1", { fetchFn: f, sleep: async () => {} }), null);
});

test("listProfileFields parses the fixture", async () => {
  const f = (async () => new Response(fixture("people-breeze-profile.json"))) as unknown as FetchFn;
  const fields = await listProfileFields(cfg, { fetchFn: f, sleep: async () => {} });
  const status = fields.find((x: any) => x.name === "Status")!;
  assert.equal(status.type, "multiple_choice");
  assert.ok(status.options.includes("Wish To Join"));
  assert.equal(fields.find((x: any) => x.type === "birthdate")!.valueKey, "birthdate");
  assert.equal(fields.find((x: any) => x.type === "grade")!.valueKey, "grade");
  assert.equal(status.valueKey, "1203833601");
});
