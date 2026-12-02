import { strict as assert } from "node:assert";
import { test, before, beforeEach, after } from "node:test";
import { Pool } from "pg";
import { SCHEMA_SQL } from "./schema";
import { setSetting, loadConfig, getSettingsView } from "./settings";

const url = process.env.TEST_DATABASE_URL;
const pool = new Pool({ connectionString: url });

before(async () => { await pool.query(SCHEMA_SQL); });
beforeEach(async () => { await pool.query("DELETE FROM settings"); });
after(async () => { await pool.end(); });

test("schema runs twice without error", { skip: !url }, async () => {
  await pool.query(SCHEMA_SQL);
  await pool.query(SCHEMA_SQL);
});

test("loadConfig defaults", { skip: !url }, async () => {
  const c = await loadConfig(pool);
  assert.deepEqual(c, { breeze: null, pco: null, timezone: "America/New_York", horizonMonths: 12 });
});

test("loadConfig reads both systems and clamps the horizon", { skip: !url }, async () => {
  await setSetting(pool, "breeze_subdomain", "GRMC");
  await setSetting(pool, "breeze_api_key", "k3y");
  await setSetting(pool, "pco_app_id", "app123");
  await setSetting(pool, "pco_secret", "sec");
  await setSetting(pool, "horizon_months", "99");
  const c = await loadConfig(pool);
  assert.deepEqual(c.breeze, { subdomain: "grmc", apiKey: "k3y" });
  assert.deepEqual(c.pco, { appId: "app123", secret: "sec" });
  assert.equal(c.horizonMonths, 24);
});

test("loadConfig rejects a bad subdomain", { skip: !url }, async () => {
  await setSetting(pool, "breeze_subdomain", "evil.com/x");
  await setSetting(pool, "breeze_api_key", "k3y");
  assert.equal((await loadConfig(pool)).breeze, null);
});

test("settings view never contains the secret", { skip: !url }, async () => {
  await setSetting(pool, "pco_app_id", "abcdefghij");
  await setSetting(pool, "pco_secret", "s3cret-value");
  await setSetting(pool, "breeze_subdomain", "grmc");
  await setSetting(pool, "breeze_api_key", "k3y");
  const v = await getSettingsView(pool);
  const s = JSON.stringify(v);
  assert.ok(!s.includes("s3cret-value"));
  assert.ok(!s.includes("k3y"));
  assert.equal(v.hasPco, true);
  assert.equal(v.hasBreeze, true);
  assert.equal(v.pcoAppIdHint, "abcdef…");
});
