import { strict as assert } from "node:assert";
import { test, before, after, beforeEach } from "node:test";
import Fastify, { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { SCHEMA_SQL } from "./schema";
import { settingsRoutes } from "./routes/settings";
import { meRoutes } from "./routes/me";
import { getSetting, setSetting } from "./settings";
import { TECHNICAL_FIELDS, changesTechnicalSetup } from "./settings-access";

const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
let app: FastifyInstance;

before(async () => {
  await pool.query(SCHEMA_SQL);
  app = Fastify();
  await app.register(settingsRoutes, { db: pool });
  await app.register(meRoutes);
  await app.ready();
});
beforeEach(async () => { await pool.query("DELETE FROM settings"); });
after(async () => { await app.close(); await pool.query("DELETE FROM settings"); await pool.end(); });

const staff = { "x-auth-email": "staff@x.org", "x-auth-roles": "user" };
const admin = { "x-auth-email": "admin@x.org", "x-auth-roles": "admin" };
const save = (headers: Record<string, string>, payload: object) => app.inject({ method: "POST", url: "/api/settings", payload, headers });

const SECRETS = {
  anthropicKey: "sk-ant-api03-SECRETSECRET", mailchimpKey: "mailchimpSECRET-us21", metricoolToken: "metricoolSECRET",
  r2AccessKeyId: "r2idSECRET", r2SecretAccessKey: "r2SECRET", buzzsproutToken: "buzzSECRET",
  youtubeClientSecret: "ytSECRET", resendKey: "re_SECRET", breezeKey: "breezeSECRET", siteApiKey: "siteSECRETSECRETSECRET",
};

test("every key and token is a technical field", () => {
  for (const field of Object.keys(SECRETS)) assert.equal(TECHNICAL_FIELDS[field]?.[1], "secret", field);
});

test("staff cannot save a key, a token or a connection, and nothing is written", async () => {
  const technical: Record<string, string> = {
    ...SECRETS, mailchimpServer: "us21", metricoolUserId: "1", metricoolBlogId: "2", r2AccountId: "acct", r2Bucket: "b",
    r2PublicBaseUrl: "https://media.example.org", buzzsproutPodcastId: "9", buzzsproutPodcastName: "Pod",
    youtubeClientId: "id.apps.googleusercontent.com", mailFrom: "a@x.org", publicBaseUrl: "https://social.example.org",
    breezeSubdomain: "grmc", siteApiUrl: "https://api.example.org",
  };
  assert.deepEqual(Object.keys(technical).sort(), Object.keys(TECHNICAL_FIELDS).sort(), "this test covers every technical field");
  for (const [field, value] of Object.entries(technical)) {
    // Sent with an everyday setting, to show the whole save is refused.
    const r = await save(staff, { [field]: value, houseVoice: "Changed." });
    assert.equal(r.statusCode, 403, field);
    assert.equal(r.json().ok, false);
    assert.match(r.json().error, /hub administrator/);
  }
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM settings")).rows[0].n, 0);
  // No role header at all is not an administrator either.
  assert.equal((await save({ "x-auth-email": "staff@x.org" }, { anthropicKey: "k" })).statusCode, 403);
});

test("staff can still save the everyday settings", async () => {
  const r = await save(staff, {
    houseVoice: "Be brief.", defaultPostTime: "10:30", defaultTimezone: "America/Chicago",
    gnSendDow: 4, gnCreateAt: "18:00", breezeDefaultOwner: "owner@x.org",
    breezeCalendars: ["1", "2"], breezeCalendarNames: { "1": "Main", "2": "Choir" },
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().ok, true);
  assert.equal(await getSetting(pool, "house_voice"), "Be brief.");
  assert.equal(await getSetting(pool, "default_post_time"), "10:30");
  assert.equal(await getSetting(pool, "default_timezone"), "America/Chicago");
  assert.equal(await getSetting(pool, "gn_send_dow"), "4");
  assert.equal(await getSetting(pool, "breeze_default_owner"), "owner@x.org");
  assert.equal(await getSetting(pool, "breeze_calendars"), '["1","2"]');
});

test("a page that sends back the connection values it was shown can still save", async () => {
  await setSetting(pool, "mailchimp_server", "us21");
  await setSetting(pool, "public_base_url", "https://social.example.org");
  await setSetting(pool, "breeze_subdomain", "grmc");
  const same = { mailchimpServer: " us21 ", publicBaseUrl: "https://social.example.org/", breezeSubdomain: "GRMC", anthropicKey: "", houseVoice: "Be brief." };
  assert.equal(await changesTechnicalSetup(pool, same), false);
  const r = await save(staff, same);
  assert.equal(r.statusCode, 200);
  assert.equal(await getSetting(pool, "house_voice"), "Be brief.");
  // The same request with one value changed is a change.
  assert.equal((await save(staff, { ...same, mailchimpServer: "us5" })).statusCode, 403);
  assert.equal(await getSetting(pool, "mailchimp_server"), "us21");
});

test("a hub administrator saves keys, and no route hands one back", async () => {
  const r = await save(admin, { ...SECRETS, mailchimpServer: "us21", metricoolUserId: "1", r2Bucket: "b", buzzsproutPodcastId: "9", youtubeClientId: "cid", breezeSubdomain: "grmc" });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().ok, true);
  assert.equal(await getSetting(pool, "anthropic_api_key"), SECRETS.anthropicKey);
  assert.equal(await getSetting(pool, "breeze_api_key"), SECRETS.breezeKey);
  for (const headers of [staff, admin]) {
    const view = await app.inject({ method: "GET", url: "/api/settings", headers });
    assert.equal(view.statusCode, 200);
    assert.equal(view.json().hasAnthropicKey, true);
    assert.equal(view.json().hasBreeze, true);
    assert.ok(!view.body.includes("SECRET"), "no key, token or secret in the settings view");
  }
});

test("/api/me says whether the page should offer the technical setup", async () => {
  assert.equal((await app.inject({ method: "GET", url: "/api/me", headers: staff })).json().isAdmin, false);
  assert.equal((await app.inject({ method: "GET", url: "/api/me", headers: admin })).json().isAdmin, true);
});

test("connecting or disconnecting YouTube is a hub administrator's", async () => {
  const { youtubeRoutes } = await import("./routes/youtube");
  const { pool: appPool } = await import("./db");
  const yt = Fastify();
  await yt.register(youtubeRoutes);
  try {
    // Each is refused before anything is read or stored.
    const off = await yt.inject({ method: "POST", url: "/api/youtube/disconnect", headers: staff });
    assert.equal(off.statusCode, 403);
    assert.match(off.json().error, /hub administrator/);
    const connect = await yt.inject({ method: "GET", url: "/api/youtube/connect", headers: staff });
    assert.equal(connect.statusCode, 302);
    assert.match(decodeURIComponent(String(connect.headers.location)), /^\/#settings\/.*hub administrator/);
    const back = await yt.inject({ method: "GET", url: "/api/youtube/callback?code=c&state=s", headers: staff });
    assert.equal(back.statusCode, 302);
    assert.match(decodeURIComponent(String(back.headers.location)), /^\/#settings\/.*hub administrator/);
  } finally {
    await yt.close();
    await appPool.end();
  }
});

test("the website's address and key are technical, and the address is tidied", async () => {
  assert.equal((await save(admin, { siteApiUrl: " api.example.org/ ", siteApiKey: " siteSECRETSECRETSECRET " })).json().ok, true);
  assert.equal(await getSetting(pool, "site_api_url"), "https://api.example.org");
  assert.equal(await getSetting(pool, "site_api_key"), "siteSECRETSECRETSECRET");
  // The page sends the address back as it was shown: not a change, even with a slash added.
  assert.equal(await changesTechnicalSetup(pool, { siteApiUrl: "https://api.example.org/", houseVoice: "Be brief." }), false);
  assert.equal((await save(staff, { siteApiUrl: "https://api.example.org/", houseVoice: "Be brief." })).statusCode, 200);
  assert.equal((await save(staff, { siteApiUrl: "https://elsewhere.example.org" })).statusCode, 403);
  assert.equal((await save(staff, { siteApiKey: "another-key-another-key" })).statusCode, 403);
  assert.equal(await getSetting(pool, "site_api_url"), "https://api.example.org");
  const view = (await app.inject({ method: "GET", url: "/api/settings", headers: staff })).json();
  assert.equal(view.siteApiUrl, "https://api.example.org");
  assert.equal(view.hasSiteApi, true);
  assert.ok(!JSON.stringify(view).includes("siteSECRET"), "the view never carries the website key");
});

test("an address that isn't one is refused, and nothing is saved", async () => {
  const r = await save(admin, { siteApiUrl: "ftp://api.example.org", houseVoice: "Changed." });
  assert.deepEqual(r.json(), { ok: false, error: "That isn't a web address." });
  assert.equal(await getSetting(pool, "site_api_url"), "");
  assert.equal(await getSetting(pool, "house_voice"), "");
});
