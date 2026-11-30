import { strict as assert } from "node:assert";
import { test } from "node:test";
import { buildPush, selectContentStaff, signBody } from "./content-staff";
import { appHref, isForwardAuthProtected } from "../apps/host";

test("signs the body as the api expects", () => {
  // Fixture computed independently with:
  //   printf '%s' "1700000000.$BODY" | openssl dgst -sha256 -hmac fixture-secret
  const body = '{"staff":[{"email":"ann@grmc.org","name":"Ann Lee"}]}';
  const expected = "48b3a8588b40872714fdfbe32f5acfc9be5070f23c7c8847d254fc7f34aa3730";
  assert.equal(signBody("fixture-secret", 1700000000, body), `t=1700000000,v1=${expected}`);

  const push = buildPush(
    [{ email: "ann@grmc.org", name: "Ann Lee" }],
    "fixture-secret",
    1700000000
  );
  assert.equal(push.body, body);
  assert.equal(push.signature, `t=1700000000,v1=${expected}`);
});

test("lists only active users granted content", () => {
  const rows = [
    { email: "Ann@GRMC.org", name: "Ann Lee", active: true, has_content: true },
    { email: "off@grmc.org", name: "Off", active: false, has_content: true },
    { email: "nogrant@grmc.org", name: "No Grant", active: true, has_content: false },
    { email: "bob@grmc.org", name: "  ", active: true, has_content: true },
    { email: "ann@grmc.org", name: "Dup", active: true, has_content: true },
  ];
  assert.deepEqual(selectContentStaff(rows), [
    { email: "ann@grmc.org", name: "Ann Lee" },
    { email: "bob@grmc.org" },
  ]);
});

test("an external app links to its url and is not forward-auth protected", () => {
  const external = { subdomain: "content", url: "https://content.grmc.app" };
  const internal = { subdomain: "social", url: null };
  assert.equal(appHref(external, "grmc.app"), "https://content.grmc.app");
  assert.equal(appHref(internal, "grmc.app"), "https://social.grmc.app/");
  assert.equal(isForwardAuthProtected(external), false);
  assert.equal(isForwardAuthProtected(internal), true);
});

import { pushContentStaff, type SyncDeps } from "./content-staff";

function deps(over: Partial<SyncDeps>): { d: SyncDeps; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const d: SyncDeps = {
    url: "https://api.example/hub/staff",
    secret: "s",
    loadRows: async () => ({
      contentAppExists: true,
      rows: [{ email: "a@b.org", name: null, active: true, has_content: true }],
    }),
    fetchFn: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch,
    now: () => 1700000000_000,
    log: { info: () => {}, warn: () => {} },
    ...over,
  };
  return { d, calls };
}

test("push sends the signed body, never throws, and skips when unconfigured", async () => {
  const ok = deps({});
  await pushContentStaff(ok.d);
  assert.equal(ok.calls.length, 1);
  assert.equal(ok.calls[0].init.body, '{"staff":[{"email":"a@b.org"}]}');
  const hdr = (ok.calls[0].init.headers as Record<string, string>)["x-hub-signature"];
  assert.match(hdr, /^t=1700000000,v1=[0-9a-f]{64}$/);

  const unset = deps({ secret: undefined });
  await pushContentStaff(unset.d);
  assert.equal(unset.calls.length, 0);

  const boom = deps({ fetchFn: (async () => { throw new Error("down"); }) as unknown as typeof fetch });
  await pushContentStaff(boom.d); // must resolve
});

async function sentBody(over: Partial<SyncDeps>): Promise<string[]> {
  const { d, calls } = deps(over);
  await pushContentStaff(d);
  return calls.map((c) => String(c.init.body));
}

test("revoking the last user sends a signed empty list with allowEmpty", async () => {
  const { d, calls } = deps({
    loadRows: async () => ({
      contentAppExists: true,
      rows: [{ email: "a@b.org", name: null, active: false, has_content: true }],
    }),
  });
  await pushContentStaff(d);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.body, '{"staff":[],"allowEmpty":true}');
  const hdr = (calls[0].init.headers as Record<string, string>)["x-hub-signature"];
  assert.equal(hdr, signBody("s", 1700000000, '{"staff":[],"allowEmpty":true}'));
});

test("a failed query or a missing content app sends nothing", async () => {
  assert.deepEqual(
    await sentBody({ loadRows: async () => { throw new Error("db down"); } }),
    []
  );
  assert.deepEqual(
    await sentBody({ loadRows: async () => ({ contentAppExists: false, rows: [] }) }),
    []
  );
});

test("a non-empty list never carries allowEmpty", async () => {
  const [body] = await sentBody({});
  assert.ok(!body.includes("allowEmpty"));
});

test("over-long names are truncated and over-long emails skipped", () => {
  const skipped = { count: 0 };
  const long = "x".repeat(300);
  const out = selectContentStaff(
    [
      { email: "a@b.org", name: "  " + long + "  ", active: true, has_content: true },
      { email: long + "@b.org", name: "Big", active: true, has_content: true },
    ],
    skipped
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].name?.length, 200);
  assert.equal(skipped.count, 1);
});

test("emails the api's validator would reject are skipped, never sent", () => {
  const skipped = { count: 0 };
  const row = (email: string) => ({ email, name: null, active: true, has_content: true });
  const out = selectContentStaff(
    [
      row("ok@church.org"),
      row("Mixed.Case+tag@Church.org"),
      row("admin@localhost"), // no TLD
      row("no-at-sign"),
      row("two words@church.org"),
      row("a..b@church.org"),
      row("@church.org"),
    ],
    skipped
  );
  assert.deepEqual(
    out.map((s) => s.email),
    ["mixed.case+tag@church.org", "ok@church.org"]
  );
  assert.equal(skipped.count, 5);
});
