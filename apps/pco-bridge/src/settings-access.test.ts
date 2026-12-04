import { strict as assert } from "node:assert";
import { test, before, beforeEach, after } from "node:test";
import Fastify, { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { settingsRoutes } from "./routes/settings";
import { meRoutes } from "./routes/me";
import { resetDb } from "./testutil";
import { getSetting, setSetting } from "./settings";

const url = process.env.TEST_DATABASE_URL;
const pool = new Pool({ connectionString: url });
let app: FastifyInstance;

before(async () => {
  if (!url) return;
  await resetDb(pool);
  app = Fastify();
  await app.register(settingsRoutes, { db: pool });
  await app.register(meRoutes);
  await app.ready();
});
after(async () => { await app?.close(); await pool.end(); });
beforeEach(async () => { if (url) await pool.query("DELETE FROM settings"); });

const staff = { "x-auth-email": "staff@x.org", "x-auth-roles": "user" };
const admin = { "x-auth-email": "admin@x.org", "x-auth-roles": "admin" };
const save = (headers: Record<string, string>, payload: object) => app.inject({ method: "PUT", url: "/api/settings", payload, headers });

test("staff cannot save a key or point the Breeze key somewhere else, and nothing is written", { skip: !url }, async () => {
  await setSetting(pool, "breeze_subdomain", "grmc");
  for (const payload of [
    { breezeApiKey: "breezeSECRET" }, { pcoAppId: "pcoidSECRET" }, { pcoSecret: "pcoSECRET" },
    { breezeSubdomain: "elsewhere" },
    // With an everyday setting alongside: the whole save is refused.
    { pcoSecret: "pcoSECRET", horizonMonths: 3 },
  ]) {
    const r = await save(staff, payload);
    assert.equal(r.statusCode, 403, JSON.stringify(payload));
    assert.equal(r.json().ok, false);
    assert.match(r.json().error, /hub administrator/);
  }
  assert.equal((await save({ "x-auth-email": "staff@x.org" }, { pcoSecret: "k" })).statusCode, 403, "no role is not an administrator");
  assert.equal(await getSetting(pool, "breeze_subdomain"), "grmc");
  for (const key of ["breeze_api_key", "pco_app_id", "pco_secret", "horizon_months"]) assert.equal(await getSetting(pool, key), "", key);
});

test("staff can still save the time zone and months ahead", { skip: !url }, async () => {
  await setSetting(pool, "breeze_subdomain", "grmc");
  // What an older copy of the page sends: blank keys and the address it was shown.
  const r = await save(staff, { breezeSubdomain: "GRMC", breezeApiKey: "", pcoAppId: " ", pcoSecret: "", timezone: "America/Chicago", horizonMonths: 6 });
  assert.equal(r.statusCode, 200);
  assert.equal(await getSetting(pool, "timezone"), "America/Chicago");
  assert.equal(await getSetting(pool, "horizon_months"), "6");
});

test("a hub administrator saves the connections, and no route hands a key back", { skip: !url }, async () => {
  const r = await save(admin, { breezeSubdomain: "grmc", breezeApiKey: "breezeSECRET", pcoAppId: "pcoidSECRET", pcoSecret: "pcoSECRET" });
  assert.equal(r.statusCode, 200);
  assert.equal(await getSetting(pool, "pco_secret"), "pcoSECRET");
  assert.ok(!r.body.includes("SECRET"), "the save's answer carries no key");
  for (const headers of [staff, admin]) {
    const view = await app.inject({ method: "GET", url: "/api/settings", headers });
    assert.equal(view.json().hasBreeze, true);
    assert.equal(view.json().hasPco, true);
    assert.ok(!view.body.includes("SECRET"), "flags and a short hint only");
  }
});

test("/api/me says whether the page should unlock the connections", { skip: !url }, async () => {
  assert.equal((await app.inject({ method: "GET", url: "/api/me", headers: staff })).json().isAdmin, false);
  assert.equal((await app.inject({ method: "GET", url: "/api/me", headers: admin })).json().isAdmin, true);
});
