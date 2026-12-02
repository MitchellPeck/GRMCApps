import { strict as assert } from "node:assert";
import { test } from "node:test";
import { flagReason, holdWholeRun, Planned } from "./safety";
import type { SentState } from "./diff";

const sent = (o: Record<string, any> = {}): SentState => ({ attrs: { first_name: "Mary", last_name: "Smith", status: "active", ...o }, custom: {}, emails: [], phones: [], addresses: [] });
const plan = (ops: any[], create = false): Planned => ({ breezeId: "1", name: "Mary Smith", ops, create });

test("name change is flagged", () => {
  assert.equal(flagReason(plan([{ kind: "patch", attrs: { last_name: "Jones" } }]), sent()), "name change");
});

test("filling an empty name is not", () => {
  assert.equal(flagReason(plan([{ kind: "patch", attrs: { first_name: "Mary" } }]), sent({ first_name: "" })), null);
});

test("set inactive is flagged", () => {
  assert.equal(flagReason(plan([{ kind: "patch", attrs: { status: "inactive" } }]), sent()), "set inactive");
});

test("other changes and creates are not flagged", () => {
  assert.equal(flagReason(plan([{ kind: "patch", attrs: { membership: "Member" } }, { kind: "custom", fieldId: "1", value: "x" }]), sent()), null);
  assert.equal(flagReason(plan([{ kind: "patch", attrs: { first_name: "New" } }], true), null), null);
});

const many = (n: number, attrs: Record<string, any> = { membership: "Member" }) =>
  Array.from({ length: n }, (_, i) => ({ breezeId: String(i), name: "x", ops: [{ kind: "patch", attrs }], create: false } as Planned));

test("51 changes holds the run, 50 doesn't", () => {
  const limits = { people: 50, inactive: 10 };
  assert.equal(holdWholeRun(many(50), limits), null);
  assert.equal(holdWholeRun(many(51), limits), "51 people would change at once");
});

test("people with no ops don't count", () => {
  const p = many(60).map((x, i) => (i < 20 ? { ...x, ops: [] } : x));
  assert.equal(holdWholeRun(p, { people: 50, inactive: 10 }), null);
});

test("11 inactive holds the run", () => {
  assert.equal(holdWholeRun(many(11, { status: "inactive" }), { people: 50, inactive: 10 }), "11 people would be set inactive at once");
  assert.equal(holdWholeRun(many(10, { status: "inactive" }), { people: 50, inactive: 10 }), null);
});
