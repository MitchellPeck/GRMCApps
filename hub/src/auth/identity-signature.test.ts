// The vector below is also in apps/*/src/identity.test.ts: the hub signs, the apps verify.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { canonicalIdentity, identityHeaders, signIdentity } from "./identity-signature";

const VECTOR = {
  secret: "shared-test-vector-secret",
  parts: { userId: "42", email: "pat@example.org", name: "Pat Éxample", roles: "admin", timestamp: "1767225600" },
  signature: "bd3cdadd89f41d2342a0442485761cd0571d79c18b88ac7dda3611f38055baeb",
};
const who = { userId: "42", email: "pat@example.org", name: "Pat Éxample", roles: "admin" };

test("the shared vector: what the hub signs is what an app expects", () => {
  assert.equal(canonicalIdentity(VECTOR.parts), "v1\n42\npat@example.org\nPat Éxample\nadmin\n1767225600");
  assert.equal(signIdentity(VECTOR.secret, VECTOR.parts), VECTOR.signature);
});

test("without a secret the hub sends the four headers it always has", () => {
  assert.deepEqual(identityHeaders(who, "", 1767225600_000), {
    "X-Auth-User-Id": "42",
    "X-Auth-Email": "pat@example.org",
    "X-Auth-Name": "Pat Éxample",
    "X-Auth-Roles": "admin",
  });
});

test("with a secret it adds the time and a signature over all of it", () => {
  assert.deepEqual(identityHeaders(who, VECTOR.secret, 1767225600_999), {
    "X-Auth-User-Id": "42",
    "X-Auth-Email": "pat@example.org",
    "X-Auth-Name": "Pat Éxample",
    "X-Auth-Roles": "admin",
    "X-Auth-Timestamp": "1767225600",
    "X-Auth-Signature": VECTOR.signature,
  });
});

test("a different role, person or moment signs differently", () => {
  const base = identityHeaders(who, VECTOR.secret, 1767225600_000)["X-Auth-Signature"];
  assert.notEqual(identityHeaders({ ...who, roles: "user" }, VECTOR.secret, 1767225600_000)["X-Auth-Signature"], base);
  assert.notEqual(identityHeaders({ ...who, email: "sam@example.org" }, VECTOR.secret, 1767225600_000)["X-Auth-Signature"], base);
  assert.notEqual(identityHeaders(who, VECTOR.secret, 1767225601_000)["X-Auth-Signature"], base);
  assert.notEqual(identityHeaders(who, "another-secret", 1767225600_000)["X-Auth-Signature"], base);
});

test("a field cannot slide into its neighbour", () => {
  const a = signIdentity("s", { userId: "1", email: "a@x.org", name: "B", roles: "user", timestamp: "5" });
  const b = signIdentity("s", { userId: "1", email: "a@x.org", name: "", roles: "B\nuser", timestamp: "5" });
  assert.notEqual(a, b);
});
