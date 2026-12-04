// The same in every app, next to identity.ts. The vector below is also in
// hub/src/auth/identity-signature.test.ts: the hub signs, the apps verify.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import Fastify from "fastify";
import {
  MAX_SKEW_SECONDS, authConfig, canonicalIdentity, forwardedAuthHeaders, getIdentity,
  requireHubAdmin, requireSignedIdentity, signIdentity, verifyIdentity,
} from "./identity";

const VECTOR = {
  secret: "shared-test-vector-secret",
  parts: { userId: "42", email: "pat@example.org", name: "Pat Éxample", roles: "admin", timestamp: "1767225600" },
  signature: "bd3cdadd89f41d2342a0442485761cd0571d79c18b88ac7dda3611f38055baeb",
};
const NOW = Number(VECTOR.parts.timestamp) * 1000;
const signed = (over: Record<string, string | string[] | undefined> = {}) => ({
  "x-auth-user-id": VECTOR.parts.userId,
  "x-auth-email": VECTOR.parts.email,
  "x-auth-name": VECTOR.parts.name,
  "x-auth-roles": VECTOR.parts.roles,
  "x-auth-timestamp": VECTOR.parts.timestamp,
  "x-auth-signature": VECTOR.signature,
  ...over,
});

test("the shared vector: what the hub signs is what an app expects", () => {
  assert.equal(canonicalIdentity(VECTOR.parts), "v1\n42\npat@example.org\nPat Éxample\nadmin\n1767225600");
  assert.equal(signIdentity(VECTOR.secret, VECTOR.parts), VECTOR.signature);
  assert.deepEqual(verifyIdentity(signed(), VECTOR.secret, NOW), { ok: true });
});

test("any changed field breaks the signature", () => {
  for (const [key, value] of [
    ["x-auth-user-id", "43"], ["x-auth-email", "someone-else@example.org"], ["x-auth-name", "Pat"],
    ["x-auth-roles", "user"], ["x-auth-signature", VECTOR.signature.replace(/^b/, "c")],
  ]) {
    assert.deepEqual(verifyIdentity(signed({ [key]: value }), VECTOR.secret, NOW), { ok: false, reason: "bad signature" }, key);
  }
  // A new time needs a new signature, so an old one can't be given a fresh date.
  const later = String(Number(VECTOR.parts.timestamp) + 60);
  assert.deepEqual(verifyIdentity(signed({ "x-auth-timestamp": later }), VECTOR.secret, NOW), { ok: false, reason: "bad signature" });
  assert.deepEqual(verifyIdentity(signed(), "another-secret", NOW), { ok: false, reason: "bad signature" });
});

test("a field cannot slide into its neighbour", () => {
  const a = signIdentity("s", { userId: "1", email: "a@x.org", name: "B", roles: "user", timestamp: "5" });
  const b = signIdentity("s", { userId: "1", email: "a@x.org", name: "", roles: "B\nuser", timestamp: "5" });
  assert.notEqual(a, b);
});

test("unsigned, doubled and malformed headers are refused", () => {
  assert.deepEqual(verifyIdentity({ "x-auth-email": "pat@example.org" }, VECTOR.secret, NOW), { ok: false, reason: "unsigned" });
  assert.deepEqual(verifyIdentity(signed({ "x-auth-signature": undefined }), VECTOR.secret, NOW), { ok: false, reason: "unsigned" });
  assert.deepEqual(verifyIdentity(signed({ "x-auth-signature": [VECTOR.signature, VECTOR.signature] }), VECTOR.secret, NOW), { ok: false, reason: "unsigned" });
  assert.deepEqual(verifyIdentity(signed({ "x-auth-timestamp": "yesterday" }), VECTOR.secret, NOW), { ok: false, reason: "bad timestamp" });
  assert.deepEqual(verifyIdentity(signed({ "x-auth-signature": "short" }), VECTOR.secret, NOW), { ok: false, reason: "bad signature" });
  assert.deepEqual(verifyIdentity(signed(), "", NOW), { ok: false, reason: "no secret configured" });
});

test("a signature is good for five minutes either way, and no longer", () => {
  const edge = MAX_SKEW_SECONDS * 1000;
  assert.equal(verifyIdentity(signed(), VECTOR.secret, NOW + edge).ok, true);
  assert.equal(verifyIdentity(signed(), VECTOR.secret, NOW - edge).ok, true);
  assert.deepEqual(verifyIdentity(signed(), VECTOR.secret, NOW + edge + 1000), { ok: false, reason: "expired" });
  assert.deepEqual(verifyIdentity(signed(), VECTOR.secret, NOW - edge - 1000), { ok: false, reason: "expired" });
});

test("enforcement is off unless AUTH_HEADER_ENFORCE is exactly 1", () => {
  assert.deepEqual(authConfig({}), { secret: "", enforce: false });
  assert.deepEqual(authConfig({ AUTH_HEADER_SECRET: " s ", AUTH_HEADER_ENFORCE: "true" }), { secret: "s", enforce: false });
  assert.deepEqual(authConfig({ AUTH_HEADER_SECRET: "s", AUTH_HEADER_ENFORCE: "1" }), { secret: "s", enforce: true });
});

// A small app shaped like the real ones: one gated route, one token route outside the sign-in.
async function appWith(env: Record<string, string | undefined>) {
  const app = Fastify();
  app.addHook("onRequest", requireSignedIdentity((path) => path.startsWith("/open/"), env));
  app.get("/api/me", async (req) => ({ ...getIdentity(req), forward: forwardedAuthHeaders(req) }));
  app.get("/api/admin", { preHandler: requireHubAdmin }, async () => ({ ok: true }));
  app.get("/open/:token", async () => ({ ok: true }));
  await app.ready();
  return app;
}
// Signed now, so the hook's own clock accepts it.
const fresh = (roles = "admin", secret = VECTOR.secret) => {
  const parts = { ...VECTOR.parts, roles, timestamp: String(Math.floor(Date.now() / 1000)) };
  return signed({ "x-auth-roles": roles, "x-auth-timestamp": parts.timestamp, "x-auth-signature": signIdentity(secret, parts) }) as Record<string, string>;
};

test("with no secret, or a secret but no enforcement, requests pass as they always did", async () => {
  for (const env of [{}, { AUTH_HEADER_SECRET: VECTOR.secret }, { AUTH_HEADER_SECRET: VECTOR.secret, AUTH_HEADER_ENFORCE: "0" }]) {
    const app = await appWith(env);
    const r = await app.inject({ method: "GET", url: "/api/me", headers: { "x-auth-email": "pat@example.org", "x-auth-name": "Pat" } });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().email, "pat@example.org");
    assert.equal(r.json().isAdmin, false);
    await app.close();
  }
});

test("with enforcement on, only the hub's signature gets in", async () => {
  const app = await appWith({ AUTH_HEADER_SECRET: VECTOR.secret, AUTH_HEADER_ENFORCE: "1" });
  const bare = await app.inject({ method: "GET", url: "/api/me", headers: { "x-auth-email": "pat@example.org", "x-auth-roles": "admin" } });
  assert.equal(bare.statusCode, 401);
  assert.equal(bare.json().ok, false);
  assert.equal((await app.inject({ method: "GET", url: "/api/me", headers: fresh("admin", "a-guess") })).statusCode, 401);
  assert.equal((await app.inject({ method: "GET", url: "/api/me", headers: signed() as Record<string, string> })).statusCode, 401, "the old vector has expired");
  // Signed as a user, then claiming admin.
  assert.equal((await app.inject({ method: "GET", url: "/api/admin", headers: { ...fresh("user"), "x-auth-roles": "admin" } })).statusCode, 401);

  const ok = await app.inject({ method: "GET", url: "/api/me", headers: fresh() });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().email, VECTOR.parts.email);
  assert.equal(ok.json().isAdmin, true);
  // What is passed on to another app is exactly what arrived, so it verifies there too.
  assert.equal(verifyIdentity(ok.json().forward, VECTOR.secret).ok, true);
  await app.close();
});

test("token routes outside the sign-in keep working under enforcement", async () => {
  const app = await appWith({ AUTH_HEADER_SECRET: VECTOR.secret, AUTH_HEADER_ENFORCE: "1" });
  assert.equal((await app.inject({ method: "GET", url: "/open/abc?x=1" })).statusCode, 200);
  // A path dressed up to look open is not.
  for (const url of ["/open/../api/me", "/open/%2e%2e/api/me", "/open//api/me", "/open/..%2fapi/me"]) {
    assert.equal((await app.inject({ method: "GET", url })).statusCode, 401, url);
  }
  await app.close();
});

test("enforcement without a secret refuses rather than trusting anyone", async () => {
  const app = await appWith({ AUTH_HEADER_ENFORCE: "1" });
  assert.equal((await app.inject({ method: "GET", url: "/api/me", headers: fresh() })).statusCode, 401);
  assert.equal((await app.inject({ method: "GET", url: "/open/abc" })).statusCode, 200);
  await app.close();
});

test("the hub administrator role is read from X-Auth-Roles", async () => {
  const app = await appWith({});
  const get = (roles?: string) => app.inject({ method: "GET", url: "/api/admin", headers: roles === undefined ? {} : { "x-auth-roles": roles } });
  assert.equal((await get()).statusCode, 403);
  assert.equal((await get("user")).statusCode, 403);
  assert.equal((await get("administrator")).statusCode, 403);
  assert.equal((await get("admin")).statusCode, 200);
  assert.equal((await get("user, admin")).statusCode, 200);
  assert.equal((await get()).json().ok, false);
  await app.close();
});
