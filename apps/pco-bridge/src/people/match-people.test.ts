import { strict as assert } from "node:assert";
import { test } from "node:test";
import { matchPeople } from "./match-people";
import type { BreezePerson } from "./types";
import type { PcoPerson } from "./pco-people";

const bz = (id: string, first: string, last: string, emails: string[] = [], phones: string[] = []): BreezePerson => ({
  breezeId: id, firstName: first, lastName: last, nickname: "", middleName: "", familyId: null, familyRole: null, fields: {},
  emails: emails.map((a, i) => ({ address: a, primary: i === 0 })), phones: phones.map((n, i) => ({ number: n, kind: "mobile", primary: i === 0 })), addresses: [],
});
const pc = (id: string, first: string, last: string, o: { remote?: string; emails?: string[]; phones?: string[] } = {}): PcoPerson => ({
  id, firstName: first, lastName: last, remoteId: o.remote ?? null, status: "active", membership: null, attrs: {},
  emails: (o.emails ?? []).map((a, i) => ({ id: `e${id}${i}`, address: a, primary: i === 0 })),
  phones: (o.phones ?? []).map((n, i) => ({ id: `p${id}${i}`, number: n, kind: "mobile", primary: i === 0 })),
  addresses: [], householdIds: [],
});
const none = new Set<string>();

test("links on the stored Breeze id", () => {
  const r = matchPeople([bz("42", "Mary", "Smith")], [pc("501", "Maria", "Smyth", { remote: "42" })], none, none);
  assert.deepEqual(r.links, [{ breezeId: "42", pcoId: "501", how: "breeze-id" }]);
});

test("duplicate stored ids on the PCO side are not linked", () => {
  const r = matchPeople([bz("42", "Mary", "Smith")], [pc("501", "Mary", "Smith", { remote: "42" }), pc("502", "Mary", "Smith", { remote: "42" })], none, none);
  assert.deepEqual(r.links, []);
  assert.deepEqual(r.candidates, [{ breezeId: "42", pcoIds: ["501", "502"] }]);
});

test("links on name plus email", () => {
  const r = matchPeople([bz("42", "Mary", "Smith", ["Mary@x.org"])], [pc("501", "mary", "smith", { emails: ["mary@X.org"] })], none, none);
  assert.deepEqual(r.links, [{ breezeId: "42", pcoId: "501", how: "name+contact" }]);
});

test("links on name plus phone digits", () => {
  const r = matchPeople([bz("42", "Mary", "Smith", [], ["(616) 555-0101"])], [pc("501", "Mary", "Smith", { phones: ["616.555.0101"] })], none, none);
  assert.equal(r.links.length, 1);
});

test("shared family email alone is not a match", () => {
  const r = matchPeople(
    [bz("1", "Mary", "Smith", ["smiths@x.org"]), bz("2", "John", "Smith", ["smiths@x.org"])],
    [pc("501", "Mary", "Smith", { emails: ["smiths@x.org"] })], none, none
  );
  assert.deepEqual(r.links, []);
  assert.deepEqual(r.candidates, [{ breezeId: "1", pcoIds: ["501"] }]);
  assert.deepEqual(r.breezeOnly, ["2"]);
});

test("nickname vs first name goes to candidates", () => {
  const r = matchPeople([bz("42", "Jon", "Smith", ["jon@x.org"])], [pc("501", "Jonathan", "Smith", { emails: ["jon@x.org"] })], none, none);
  assert.deepEqual(r.links, []);
  assert.deepEqual(r.candidates, [{ breezeId: "42", pcoIds: ["501"] }]);
});

test("a PCO person whose remote_id belongs to someone else is not offered by name", () => {
  const r = matchPeople([bz("42", "Mary", "Smith")], [pc("501", "Mary", "Smith", { remote: "77" })], none, none);
  assert.deepEqual(r.links, []);
  assert.deepEqual(r.candidates, []);
  assert.deepEqual(r.breezeOnly, ["42"]);
});

test("already linked people are skipped", () => {
  const r = matchPeople([bz("42", "Mary", "Smith")], [pc("501", "Mary", "Smith", { remote: "42" })], new Set(["42"]), new Set(["501"]));
  assert.deepEqual(r, { links: [], candidates: [], breezeOnly: [], pcoOnlyCount: 0 });
});

test("pcoOnlyCount counts unlinked PCO people left over", () => {
  const r = matchPeople([bz("42", "Mary", "Smith")], [pc("501", "Mary", "Smith", { remote: "42" }), pc("502", "Kid", "Jones")], none, none);
  assert.equal(r.pcoOnlyCount, 1);
});

test("a re-entered person goes to candidates when their old record's Breeze id is gone", () => {
  const r = matchPeople([bz("77", "Mary", "Smith", ["m@x.org"])], [pc("501", "Mary", "Smith", { remote: "42", emails: ["m@x.org"] })], none, none,
    { currentBreezeIds: new Set(["77"]) });
  assert.deepEqual(r.candidates, [{ breezeId: "77", pcoIds: ["501"] }]);
});

test("a linked record whose Breeze person is missing is offered, never auto-linked", () => {
  const r = matchPeople([bz("77", "Mary", "Smith", ["m@x.org"])], [pc("501", "Mary", "Smith", { remote: "42", emails: ["m@x.org"] })], none, new Set(["501"]),
    { currentBreezeIds: new Set(["77"]), reofferPco: new Set(["501"]) });
  assert.deepEqual(r.links, []);
  assert.deepEqual(r.candidates, [{ breezeId: "77", pcoIds: ["501"] }]);
});
