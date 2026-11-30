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
    loadRows: async () => [{ email: "a@b.org", name: null, active: true, has_content: true }],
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

test("push sends the signed body, never throws, and skips when unconfigured or empty", async () => {
  const ok = deps({});
  await pushContentStaff(ok.d);
  assert.equal(ok.calls.length, 1);
  assert.equal(ok.calls[0].init.body, '{"staff":[{"email":"a@b.org"}]}');
  const hdr = (ok.calls[0].init.headers as Record<string, string>)["x-hub-signature"];
  assert.match(hdr, /^t=1700000000,v1=[0-9a-f]{64}$/);

  const unset = deps({ secret: undefined });
  await pushContentStaff(unset.d);
  assert.equal(unset.calls.length, 0);

  const empty = deps({ loadRows: async () => [] });
  await pushContentStaff(empty.d);
  assert.equal(empty.calls.length, 0);

  const boom = deps({ fetchFn: (async () => { throw new Error("down"); }) as unknown as typeof fetch });
  await pushContentStaff(boom.d); // must resolve
});
