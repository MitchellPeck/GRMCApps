import { strict as assert } from "node:assert";
import { test } from "node:test";
import { diff, sentAtLink, applyOk, SentState, emailKey } from "./diff";
import type { Desired } from "./mapping";
import type { PcoPerson } from "./pco-people";

const want = (o: Partial<Desired> = {}): Desired => ({
  attrs: { first_name: "Mary", last_name: "Smith", status: "active", remote_id: 42, membership: "Member" },
  custom: {}, emails: [{ address: "mary@example.org", primary: true }],
  phones: [{ number: "(616) 555-0101", kind: "mobile", primary: true }], addresses: null, warnings: [], ...o,
});
const pco = (o: Partial<PcoPerson> = {}): PcoPerson => ({
  id: "501", firstName: "Mary", lastName: "Smith", remoteId: "42", status: "active", membership: "Member",
  attrs: { first_name: "Mary", last_name: "Smith", status: "active", remote_id: 42, membership: "Member" },
  emails: [{ id: "e1", address: "Mary@Example.org", primary: true }, { id: "e2", address: "login@church.org", primary: false }],
  phones: [{ id: "p1", number: "616.555.0101", kind: "mobile", primary: true }],
  addresses: [], householdIds: [], ...o,
});

test("no change, no ops", () => {
  assert.deepEqual(diff(sentAtLink(pco(), want()), want()), []);
});

test("changed attrs are one patch", () => {
  const ops = diff(sentAtLink(pco(), want()), want({ attrs: { ...want().attrs, last_name: "Jones", membership: "Guest" } }));
  assert.deepEqual(ops, [{ kind: "patch", attrs: { last_name: "Jones", membership: "Guest" } }]);
});

test("attributes PCO didn't report are written once", () => {
  const ops = diff(sentAtLink(pco(), want()), want({ attrs: { ...want().attrs, birthdate: "1960-04-02" } }));
  assert.deepEqual(ops, [{ kind: "patch", attrs: { birthdate: "1960-04-02" } }]);
});

test("remote_id 42 and \"42\" are the same", () => {
  assert.deepEqual(diff(sentAtLink(pco({ attrs: { ...pco().attrs, remote_id: "42" } }), want()), want()), []);
});

test("PCO-only email is never removed", () => {
  let sent: SentState = sentAtLink(pco(), want());
  assert.ok(!sent.emails.some((e: any) => e.id === "e2"), "login email not owned");
  const next = want({ emails: [{ address: "mary.new@example.org", primary: true }] });
  const ops = diff(sent, next);
  assert.deepEqual(ops, [
    { kind: "add", sub: "emails", value: { address: "mary.new@example.org", primary: true } },
    { kind: "remove", sub: "emails", id: "e1" },
  ]);
  for (const op of ops) sent = applyOk(sent, op, op.kind === "add" ? "e9" : undefined);
  assert.deepEqual(diff(sent, next), []);
  assert.ok(!JSON.stringify(ops).includes("e2"));
});

test("email case changes are not a change", () => {
  assert.equal(emailKey("Mary@Example.org"), emailKey("mary@example.org"));
  assert.deepEqual(diff(sentAtLink(pco(), want()), want({ emails: [{ address: "MARY@example.org", primary: true }] })), []);
});

test("phone matched by digits", () => {
  assert.deepEqual(diff(sentAtLink(pco(), want()), want({ phones: [{ number: "616-555-0101", kind: "mobile", primary: true }] })), []);
});

test("primary moves with Breeze", () => {
  const two = { emails: [{ address: "mary@example.org", primary: false }, { address: "m2@example.org", primary: true }] };
  let sent = sentAtLink(pco(), want(two));
  const ops = diff(sent, want(two));
  assert.deepEqual(ops, [
    { kind: "update", sub: "emails", id: "e1", value: { address: "mary@example.org", primary: false } },
    { kind: "add", sub: "emails", value: { address: "m2@example.org", primary: true } },
  ]);
});

test("an unmanaged kind produces no ops even if sent has entries", () => {
  assert.deepEqual(diff(sentAtLink(pco(), want()), want({ phones: null })), []);
});

test("custom values are set one op each", () => {
  const ops = diff(sentAtLink(pco(), want()), want({ custom: { "555": "hello" } }));
  assert.deepEqual(ops, [{ kind: "custom", fieldId: "555", value: "hello" }]);
});

test("applyOk records the new id after add", () => {
  const s = applyOk(sentAtLink(pco(), want()), { kind: "add", sub: "phone_numbers", value: { number: "1", kind: "home", primary: false } }, "p7");
  assert.ok(s.phones.some((p: any) => p.id === "p7" && p.number === "1"));
});
