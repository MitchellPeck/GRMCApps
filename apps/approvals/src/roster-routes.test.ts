// Who may change the approver roster, through the real routes. config reads
// its env on first import and db.ts builds its pool from it, so both are set
// up here before anything is imported.
import { strict as assert } from "node:assert";
import { test, after } from "node:test";

const url = process.env.TEST_DATABASE_URL;
for (const name of ["APPROVALS_DB_USER", "APPROVALS_DB_PASSWORD", "APPROVALS_DB_NAME"]) process.env[name] ??= "test";

let app: any = null, pool: any = null;
async function setup() {
  if (app) return;
  const { config } = await import("./config");
  if (url) config.databaseUrl = url;
  ({ pool } = await import("./db"));
  const Fastify = (await import("fastify")).default;
  app = Fastify();
  await app.register((await import("./routes/roster")).rosterRoutes);
  await app.register((await import("./routes/me")).meRoutes);
  if (url) {
    await pool.query((await import("./schema")).SCHEMA_SQL);
    await pool.query("DELETE FROM roster");
  }
}
after(async () => { if (app) await app.close(); if (pool) await pool.end(); });

const staff = { "x-auth-email": "staff@x.org", "x-auth-roles": "user" };
const admin = { "x-auth-email": "admin@x.org", "x-auth-roles": "admin" };

// Needs no database: the request is refused before anything is read.
test("staff cannot add an approver or switch one off", async () => {
  await setup();
  for (const headers of [staff, { "x-auth-email": "staff@x.org" }, {}]) {
    const add = await app.inject({ method: "POST", url: "/api/roster", headers, payload: { name: "Me", email: "staff@x.org" } });
    assert.equal(add.statusCode, 403);
    assert.equal(add.json().ok, false);
    assert.match(add.json().error, /hub administrator/);
    const toggle = await app.inject({ method: "POST", url: "/api/roster/1", headers, payload: { active: false } });
    assert.equal(toggle.statusCode, 403);
  }
});

test("a hub administrator manages the roster, and everyone can read it", { skip: !url }, async () => {
  await setup();
  const add = await app.inject({ method: "POST", url: "/api/roster", headers: admin, payload: { name: "Pastor Dale", email: "dale@x.org" } });
  assert.equal(add.statusCode, 200);
  assert.equal(add.json().ok, true);
  // Staff were refused above, so this is the only entry.
  const seen = (await app.inject({ method: "GET", url: "/api/roster", headers: staff })).json();
  assert.equal(seen.ok, true);
  assert.deepEqual(seen.roster.map((p: any) => p.email), ["dale@x.org"]);

  const id = seen.roster[0].id;
  assert.equal((await app.inject({ method: "POST", url: `/api/roster/${id}`, headers: staff, payload: { active: false } })).statusCode, 403);
  assert.equal((await app.inject({ method: "GET", url: "/api/roster", headers: staff })).json().roster.length, 1, "still active");
  assert.equal((await app.inject({ method: "POST", url: `/api/roster/${id}`, headers: admin, payload: { active: false } })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/api/roster", headers: staff })).json().roster.length, 0);
  assert.equal((await app.inject({ method: "GET", url: "/api/roster?all=1", headers: staff })).json().roster.length, 1);
  await pool.query("DELETE FROM roster");
});

test("/api/me says whether the page should offer the roster controls", async () => {
  await setup();
  assert.equal((await app.inject({ method: "GET", url: "/api/me", headers: staff })).json().isAdmin, false);
  assert.equal((await app.inject({ method: "GET", url: "/api/me", headers: admin })).json().isAdmin, true);
});
