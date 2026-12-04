// Who may change what in Settings, through the real routes against the test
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
  const Fastify = (await import("fastify")).default;
  app = Fastify();
  await app.register((await import("./routes/settings")).settingsRoutes);
  await app.register((await import("./routes/me")).meRoutes);
  await pool.query("DELETE FROM settings WHERE key IN ('anthropic_api_key','report_instructions','report_example','voice_mode','voice_threshold')");
}
after(async () => {
  if (pool) await pool.query("DELETE FROM settings WHERE key IN ('anthropic_api_key','report_instructions','report_example','voice_mode','voice_threshold')");
  if (app) await app.close();
  if (pool) await pool.end();
});

const staff = { "x-auth-email": "staff@x.org", "x-auth-roles": "user" };
const admin = { "x-auth-email": "admin@x.org", "x-auth-roles": "admin" };
const save = (headers: Record<string, string>, payload: object) => app.inject({ method: "POST", url: "/api/settings", payload, headers });
const stored = async (key: string) => (await pool.query("SELECT value FROM settings WHERE key = $1", [key])).rows[0]?.value ?? "";

test("staff cannot change the API key or voice recognition, and nothing is written", { skip: !url }, async () => {
  await setup();
  for (const payload of [
    { anthropicKey: "sk-ant-api03-SECRETSECRET" },
    { voiceMode: "auto" },
    { voiceThreshold: 0.5 },
    // With an everyday setting alongside: the whole save is refused.
    { anthropicKey: "sk-ant-api03-SECRETSECRET", reportInstructions: "Changed." },
  ]) {
    const r = await save(staff, payload);
    assert.equal(r.statusCode, 403, JSON.stringify(payload));
    assert.equal(r.json().ok, false);
    assert.match(r.json().error, /hub administrator/);
  }
  assert.equal((await save({ "x-auth-email": "staff@x.org" }, { anthropicKey: "k" })).statusCode, 403, "no role is not an administrator");
  for (const key of ["anthropic_api_key", "report_instructions", "voice_mode", "voice_threshold"]) assert.equal(await stored(key), "", key);
  assert.equal((await app.inject({ method: "POST", url: "/api/voices/check", headers: staff })).statusCode, 403);
});

test("staff can still save how the minutes are written", { skip: !url }, async () => {
  await setup();
  // The page sends a blank key box along with nothing else; blank means "keep it".
  const r = await save(staff, { reportInstructions: "Treasurer first.", reportExample: "An example.", anthropicKey: "  " });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().ok, true);
  assert.equal(await stored("report_instructions"), "Treasurer first.");
  assert.equal(await stored("report_example"), "An example.");
});

test("a hub administrator saves the key and voice choices, and no route hands the key back", { skip: !url }, async () => {
  await setup();
  const r = await save(admin, { anthropicKey: "sk-ant-api03-SECRETSECRET", voiceMode: "auto", voiceThreshold: 0.6 });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().ok, true);
  assert.equal(await stored("anthropic_api_key"), "sk-ant-api03-SECRETSECRET");
  assert.equal(await stored("voice_mode"), "auto");
  for (const headers of [staff, admin]) {
    const view = await app.inject({ method: "GET", url: "/api/settings", headers });
    assert.equal(view.json().hasAnthropicKey, true);
    assert.ok(!view.body.includes("SECRETSECRET"), "only a short hint of the key");
  }
});

test("/api/me says whether the page should unlock the technical setup", { skip: !url }, async () => {
  await setup();
  assert.equal((await app.inject({ method: "GET", url: "/api/me", headers: staff })).json().isAdmin, false);
  assert.equal((await app.inject({ method: "GET", url: "/api/me", headers: admin })).json().isAdmin, true);
});
