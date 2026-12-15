// APPROVALS_READ_ONLY=1: every route that could change something is refused,
// every read still answers. config reads its env on first import, so it is set
// before anything is imported (as in roster-routes.test.ts).
import { strict as assert } from "node:assert";
import { test, after } from "node:test";
import type { FastifyInstance } from "fastify";
import { READ_ONLY_ALLOWED, READ_ONLY_ERROR, SAFE_METHODS, changeAllowed, readOnlyOn } from "./read-only";

for (const name of ["APPROVALS_DB_USER", "APPROVALS_DB_PASSWORD", "APPROVALS_DB_NAME"]) process.env[name] ??= "test";

const open: FastifyInstance[] = [];
async function build(env: Record<string, string>) {
  const { buildApp } = await import("./app");
  const built = buildApp({ logger: false, env });
  open.push(built.app);
  await built.app.ready();
  return built;
}
after(async () => {
  for (const app of open) await app.close();
  await (await import("./db")).pool.end();
});

// A hub administrator: the person every other check would let through.
const admin = { "x-auth-email": "admin@x.org", "x-auth-name": "Admin", "x-auth-roles": "admin" };
const concrete = (url: string) => url.replace(/:[A-Za-z]+/g, "1");

test("the switch is APPROVALS_READ_ONLY=1 and nothing else", () => {
  assert.equal(readOnlyOn({ APPROVALS_READ_ONLY: "1" }), true);
  assert.equal(readOnlyOn({ APPROVALS_READ_ONLY: " 1 " }), true);
  for (const v of ["", "0", "true", "yes"]) assert.equal(readOnlyOn({ APPROVALS_READ_ONLY: v }), false, v);
  assert.equal(readOnlyOn({}), false);
});

test("read-only: every route that isn't a read is refused, whoever asks", async () => {
  const { app, routes } = await build({ APPROVALS_READ_ONLY: "1" });
  const changes = routes.filter((r) => !SAFE_METHODS.includes(r.method));
  // The app's whole write surface. A new route that changes something lands in
  // `changes` by its method and is checked below; this list only proves the
  // route collection is really seeing the app.
  for (const known of ["POST /api/requests", "POST /api/requests/:id/decision", "POST /api/requests/:id/versions",
    "POST /api/roster", "POST /api/roster/:id"]) {
    assert.ok(changes.some((r) => `${r.method} ${r.url}` === known), `${known} is a route`);
  }
  for (const r of changes) {
    const key = `${r.method} ${r.url}`;
    if (READ_ONLY_ALLOWED.includes(key)) continue;
    const res = await app.inject({ method: r.method as "POST", url: concrete(r.url), headers: admin, payload: { active: false } });
    assert.equal(res.statusCode, 403, key);
    assert.deepEqual(res.json(), { ok: false, readOnly: true, error: READ_ONLY_ERROR }, key);
  }
  assert.match(READ_ONLY_ERROR, /read-only/);
  assert.match(READ_ONLY_ERROR, /Sign-off has moved/);
});

test("read-only: everything allowed through is a real route, and reads are never on that list", async () => {
  const { routes } = await build({ APPROVALS_READ_ONLY: "1" });
  for (const key of READ_ONLY_ALLOWED) {
    assert.ok(routes.some((r) => `${r.method} ${r.url}` === key), `${key} is not a route of this app`);
    assert.ok(!SAFE_METHODS.includes(key.split(" ")[0]), `${key} is a read and needs no entry`);
  }
  assert.equal(changeAllowed("POST", "/api/requests"), false);
  assert.equal(changeAllowed("DELETE", undefined), false);
  assert.equal(changeAllowed("get", "/api/requests"), true);
});

test("read-only: a change to an address that isn't a route is refused too", async () => {
  const { app } = await build({ APPROVALS_READ_ONLY: "1" });
  for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
    const res = await app.inject({ method, url: "/api/anything/else", headers: admin, payload: {} });
    assert.equal(res.statusCode, 403, method);
    assert.equal(res.json().readOnly, true);
  }
});

test("read-only: an upload is refused before it is read", async () => {
  const { app } = await build({ APPROVALS_READ_ONLY: "1" });
  const boundary = "----test";
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\nBanner\r\n--${boundary}--\r\n`;
  for (const url of ["/api/requests", "/api/requests/1/versions"]) {
    const res = await app.inject({ method: "POST", url, payload: body,
      headers: { ...admin, "content-type": `multipart/form-data; boundary=${boundary}` } });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error, READ_ONLY_ERROR);
  }
});

test("read-only: reads still answer, and the page is told", async () => {
  const { app, routes } = await build({ APPROVALS_READ_ONLY: "1" });
  // Every read the app has is still a route (none was taken away)...
  for (const read of ["/api/me", "/api/roster", "/api/requests", "/api/requests/:id",
    "/api/requests/:id/versions/:n/image", "/api/approved", "/api/approved/:id/image", "/healthz"]) {
    assert.ok(routes.some((r) => r.method === "GET" && r.url === read), `GET ${read}`);
  }
  // ...and the ones that need no database answer as before.
  const me = await app.inject({ method: "GET", url: "/api/me", headers: admin });
  assert.equal(me.statusCode, 200);
  assert.deepEqual(me.json(), { ok: true, email: "admin@x.org", name: "Admin", isAdmin: true, readOnly: true });
  assert.equal((await app.inject({ method: "GET", url: "/healthz" })).statusCode, 200);
  assert.equal((await app.inject({ method: "HEAD", url: "/healthz" })).statusCode, 200);
});

test("unset: nothing is refused for being read-only, exactly as before", async () => {
  for (const env of [{}, { APPROVALS_READ_ONLY: "0" }, { APPROVALS_READ_ONLY: "" }] as Array<Record<string, string>>) {
    const { app } = await build(env);
    assert.equal((await app.inject({ method: "GET", url: "/api/me", headers: admin })).json().readOnly, false);
    // Staff adding an approver still meet the administrator check, not this one.
    const staff = await app.inject({ method: "POST", url: "/api/roster", headers: { "x-auth-email": "staff@x.org" }, payload: { name: "Me", email: "staff@x.org" } });
    assert.equal(staff.statusCode, 403);
    assert.match(staff.json().error, /hub administrator/);
    assert.equal(staff.json().readOnly, undefined);
    // A decision with a bad action is still the handler's own 400.
    const bad = await app.inject({ method: "POST", url: "/api/requests/1/decision", headers: admin, payload: { action: "nope" } });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().error, "Invalid action.");
  }
});
