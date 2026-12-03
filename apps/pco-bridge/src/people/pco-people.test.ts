import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as P from "./pco-people";
import type { FetchFn } from "../types";

const cfg = { appId: "APPID", secret: "SECRET-VALUE" };
const noSleep = async () => {};

function serve(replies: Array<{ body?: any; status?: number; headers?: Record<string, string> }>, seen: any[] = []): FetchFn {
  return (async (u: any, init: any) => {
    seen.push({ url: String(u), method: init?.method ?? "GET", body: init?.body ? JSON.parse(init.body) : undefined, headers: init?.headers });
    const r = replies.shift();
    if (!r) throw new Error("no more replies");
    const st = r.status ?? 200;
    return new Response(st === 204 ? null : JSON.stringify(r.body ?? {}), { status: st, headers: r.headers });
  }) as unknown as FetchFn;
}

// Invented values in the shape recorded by the probe (people-pco-person.json).
const pagePeople = {
  data: [{
    type: "Person", id: "501",
    attributes: { first_name: "Mary", last_name: "Smith", remote_id: 42, status: "active", membership: "Member" },
    relationships: {
      emails: { data: [{ type: "Email", id: "e1" }] }, phone_numbers: { data: [{ type: "PhoneNumber", id: "p1" }] },
      addresses: { data: [{ type: "Address", id: "a1" }] }, households: { data: [{ type: "Household", id: "h1" }] },
    },
  }],
  included: [
    { type: "Email", id: "e1", attributes: { address: "Mary@Example.org", location: "Home", primary: true } },
    { type: "PhoneNumber", id: "p1", attributes: { number: "(616) 555-0101", location: "Mobile", primary: true } },
    { type: "Address", id: "a1", attributes: { street_line_1: "1 Main St", city: "Marietta", state: "GA", zip: "30062", location: "Home", primary: true } },
  ],
  links: {},
};

test("listPcoPeople maps people with their emails, phones, addresses and households", async () => {
  const seen: any[] = [];
  const [p] = await P.listPcoPeople(cfg, { fetchFn: serve([{ body: pagePeople }], seen), sleep: noSleep });
  assert.deepEqual(p, {
    id: "501", firstName: "Mary", lastName: "Smith", remoteId: "42", status: "active", membership: "Member",
    attrs: { first_name: "Mary", last_name: "Smith", nickname: null, middle_name: null, remote_id: 42, status: "active",
      membership: "Member", birthdate: null, anniversary: null, gender: null, grade: null, child: null },
    emails: [{ id: "e1", address: "Mary@Example.org", primary: true }],
    phones: [{ id: "p1", number: "(616) 555-0101", kind: "mobile", primary: true }],
    addresses: [{ id: "a1", street: "1 Main St", city: "Marietta", state: "GA", zip: "30062", kind: "home", primary: true }],
    householdIds: ["h1"],
  });
  assert.match(seen[0].url, /include=emails%2Cphone_numbers%2Caddresses%2Chouseholds|include=emails,phone_numbers,addresses,households/);
});

test("patchPerson sends PATCH with a JSON:API body", async () => {
  const seen: any[] = [];
  await P.patchPerson(cfg, "501", { status: "inactive" }, { fetchFn: serve([{ body: { data: {} } }], seen), sleep: noSleep });
  assert.equal(seen[0].method, "PATCH");
  assert.equal(seen[0].url, "https://api.planningcenteronline.com/people/v2/people/501");
  assert.deepEqual(seen[0].body, { data: { type: "Person", id: "501", attributes: { status: "inactive" } } });
  assert.equal(seen[0].headers["Content-Type"], "application/json");
});

test("createPerson and addSub return the new id; phone kind goes out capitalised", async () => {
  const seen: any[] = [];
  const f = serve([{ status: 201, body: { data: { id: "777" } } }, { status: 201, body: { data: { id: "p9" } } }], seen);
  assert.equal(await P.createPerson(cfg, { first_name: "A", last_name: "B" }, { fetchFn: f, sleep: noSleep }), "777");
  assert.equal(await P.addSub(cfg, "777", "phone_numbers", { number: "555", kind: "mobile", primary: true }, { fetchFn: f, sleep: noSleep }), "p9");
  assert.deepEqual(seen[1].body, { data: { type: "PhoneNumber", attributes: { number: "555", location: "Mobile", primary: true } } });
});

test("address goes out with street_line_1", async () => {
  const seen: any[] = [];
  await P.addSub(cfg, "1", "addresses", { street: "1 Main", city: "C", state: "GA", zip: "1", kind: "home", primary: true },
    { fetchFn: serve([{ status: 201, body: { data: { id: "a" } } }], seen), sleep: noSleep });
  assert.deepEqual(seen[0].body.data.attributes, { street_line_1: "1 Main", city: "C", state: "GA", zip: "1", location: "Home", primary: true });
});

test("write errors name status and PCO's title, never the secret", async () => {
  await assert.rejects(
    P.patchPerson(cfg, "1", { x: 1 }, { fetchFn: serve([{ status: 422, body: { errors: [{ title: "Invalid" }] } }]), sleep: noSleep }),
    (e: any) => { assert.equal(e.message, "Planning Center refused (422): Invalid"); assert.ok(!String(e).includes("SECRET")); return true; }
  );
});

test("writes wait on 429", async () => {
  const waits: number[] = [];
  await P.deleteSub(cfg, "1", "emails", "e1", {
    fetchFn: serve([{ status: 429, headers: { "Retry-After": "3" } }, { status: 204 }]),
    sleep: async (ms: number) => { waits.push(ms); },
  });
  assert.deepEqual(waits, [3000]);
});

test("household writes", async () => {
  const seen: any[] = [];
  const memberships = { data: [{ id: "m1", relationships: { person: { data: { id: "3" } } } }, { id: "m2", relationships: { person: { data: { id: "1" } } } }], links: {} };
  const f = serve([{ status: 201, body: { data: { id: "h9" } } }, { status: 201, body: {} }, { body: memberships }, { status: 204 }, { status: 200, body: {} }], seen);
  const d = { fetchFn: f, sleep: noSleep };
  assert.equal(await P.createHousehold(cfg, "Smith Household", ["1", "2"], "1", d), "h9");
  assert.deepEqual(seen[0].body.data.relationships, {
    people: { data: [{ type: "Person", id: "1" }, { type: "Person", id: "2" }] }, primary_contact: { data: { type: "Person", id: "1" } },
  });
  await P.addHouseholdMember(cfg, "h9", "3", d);
  assert.equal(seen[1].url, "https://api.planningcenteronline.com/people/v2/households/h9/household_memberships");
  await P.removeHouseholdMember(cfg, "h9", "3", d);
  assert.equal(seen[3].method, "DELETE");
  assert.equal(seen[3].url, "https://api.planningcenteronline.com/people/v2/households/h9/household_memberships/m1");
  await P.setHouseholdPrimary(cfg, "h9", "2", d);
  assert.equal(seen[4].method, "PATCH");
  assert.deepEqual(seen[4].body.data.relationships, { primary_contact: { data: { type: "Person", id: "2" } } });
});

test("listMembershipTypes returns distinct values in use", () => {
  assert.deepEqual(P.membershipTypes([{ membership: "Member" }, { membership: null }, { membership: "Guest" }, { membership: "Member" }] as any), ["Guest", "Member"]);
});
