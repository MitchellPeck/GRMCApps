// Who may read the power settings, through the real routes against the test
// database. config is shared by reference and db.ts builds its pool on first
// import, so point it at TEST_DATABASE_URL before importing.
import { strict as assert } from "node:assert";
import { test, after } from "node:test";
import { config } from "./config";

const url = process.env.TEST_DATABASE_URL;
if (url) config.databaseUrl = url;

let app: any = null, pool: any = null;
async function setup() {
  if (app) return;
  ({ pool } = await import("./db"));
  await pool.query((await import("./schema")).SCHEMA_SQL);
  const { upsertPermissionRow } = await import("./app-users");
  await upsertPermissionRow(pool, "tvadmin@x.org", { is_admin: true });
  await upsertPermissionRow(pool, "uploader@x.org", { can_upload: true, can_schedule: true, can_manage: true, is_admin: false });
  const { setPowerActionRaw } = await import("./settings");
  await setPowerActionRaw(pool, "on", JSON.stringify({
    kind: "http", method: "POST", url: "https://plug.example/on", headers: { Authorization: "Bearer plugSECRET" }, body: "",
  }));
  const Fastify = (await import("fastify")).default;
  app = Fastify();
  await app.register((await import("./routes/power")).powerRoutes);
}
after(async () => {
  if (pool) {
    await pool.query("DELETE FROM app_users WHERE email IN ('tvadmin@x.org','uploader@x.org')");
    await (await import("./settings")).setPowerActionRaw(pool, "on", "");
    await pool.end();
  }
  if (app) await app.close();
});

test("the power action, with its address and headers, is only shown to a Narthex TV administrator", { skip: !url }, async () => {
  await setup();
  // Manage rights, and even the hub's administrator role, are not this app's admin flag.
  for (const headers of [
    { "x-auth-email": "uploader@x.org" }, { "x-auth-email": "stranger@x.org", "x-auth-roles": "admin" }, {},
  ]) {
    const r = await app.inject({ method: "GET", url: "/api/power", headers });
    assert.equal(r.statusCode, 403, JSON.stringify(headers));
    assert.ok(!r.body.includes("plugSECRET"));
  }
  const ok = await app.inject({ method: "GET", url: "/api/power", headers: { "x-auth-email": "tvadmin@x.org" } });
  assert.equal(ok.statusCode, 200);
  assert.match(ok.json().onAction, /plug\.example/);
});
