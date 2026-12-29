// SOCIALPOSTS_READ_ONLY=1: every route that could change something is refused,
// reads still answer, the calendar feeds and the Claude connector are gone, and
// no clock starts. config reads its env on first import, so it is set before
// the app is imported. Routes that take a database get the test one.
import { strict as assert } from "node:assert";
import { test, before, after } from "node:test";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { SCHEMA_SQL } from "./schema";
import { getSetting, setSetting } from "./settings";
import {
  GONE_MESSAGE, GONE_ROUTES, READ_ONLY_ERROR, REFUSED_READS, SAFE_METHODS, readOnlyAnswer, readOnlyOn,
} from "./read-only";
import { Clock, ClockName, start } from "./startup";

for (const name of ["SOCIALPOSTS_DB_USER", "SOCIALPOSTS_DB_PASSWORD", "SOCIALPOSTS_DB_NAME"]) process.env[name] ??= "test";

const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
const open: FastifyInstance[] = [];
async function build(readOnly: boolean, env: Record<string, string> = {}) {
  const { buildApp } = await import("./app");
  const built = buildApp({ readOnly, logger: false, env, db: pool });
  open.push(built.app);
  await built.app.ready();
  return built;
}
before(async () => { await pool.query(SCHEMA_SQL); });
after(async () => {
  for (const app of open) await app.close();
  await pool.query("DELETE FROM settings WHERE key = 'house_voice'");
  await pool.end();
  await (await import("./db")).pool.end();
});

// A hub administrator: the person every other check would let through.
const admin = { "x-auth-email": "admin@x.org", "x-auth-name": "Admin", "x-auth-roles": "admin" };
const concrete = (url: string) => url.replace(/:[A-Za-z]+/g, "1").replace(/\*$/, "x");

test("the switch is SOCIALPOSTS_READ_ONLY=1 and nothing else", () => {
  assert.equal(readOnlyOn({ SOCIALPOSTS_READ_ONLY: "1" }), true);
  assert.equal(readOnlyOn({ SOCIALPOSTS_READ_ONLY: " 1 " }), true);
  for (const v of ["", "0", "true", "yes"]) assert.equal(readOnlyOn({ SOCIALPOSTS_READ_ONLY: v }), false, v);
  assert.equal(readOnlyOn({}), false);
});

test("read-only: every route that isn't a read is refused with one sentence, whoever asks", async () => {
  const { app, routes } = await build(true);
  const changes = routes.filter((r) => !SAFE_METHODS.includes(r.method) && !r.url.startsWith("/mcp/") && !r.url.startsWith("/ical/"));
  // A few of the app's writes, to prove the route collection is really seeing it.
  for (const known of ["POST /api/settings", "POST /api/pipeline/content", "PATCH /api/pipeline/content/:id",
    "DELETE /api/pipeline/content/:id", "POST /api/metricool/send", "POST /api/pipeline/draft-caption",
    "POST /api/pipeline/digest/test", "POST /api/mcp/reset", "POST /api/pipeline/ical/reset", "POST /api/youtube/disconnect"]) {
    assert.ok(changes.some((r) => `${r.method} ${r.url}` === known), `${known} is a route`);
  }
  for (const r of changes) {
    const key = `${r.method} ${r.url}`;
    const res = await app.inject({ method: r.method as "POST", url: concrete(r.url), headers: admin, payload: {} });
    assert.equal(res.statusCode, 403, key);
    assert.deepEqual(res.json(), { ok: false, readOnly: true, error: READ_ONLY_ERROR }, key);
  }
  assert.match(READ_ONLY_ERROR, /read-only/);
  assert.match(READ_ONLY_ERROR, /Social has moved to the GRMC Online admin/);
  // One plain sentence.
  assert.ok(READ_ONLY_ERROR.endsWith(".") && !READ_ONLY_ERROR.slice(0, -1).includes("."));
});

test("read-only: a refused change writes nothing", async () => {
  await setSetting(pool, "house_voice", "As it was.");
  const { app } = await build(true);
  const res = await app.inject({ method: "POST", url: "/api/settings", headers: admin, payload: { houseVoice: "Changed." } });
  assert.equal(res.statusCode, 403);
  assert.equal(await getSetting(pool, "house_voice"), "As it was.");
});

test("read-only: a change to an address that isn't a route is refused too", async () => {
  const { app } = await build(true);
  for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
    const res = await app.inject({ method, url: "/api/anything/else", headers: admin, payload: {} });
    assert.equal(res.statusCode, 403, method);
    assert.equal(res.json().readOnly, true);
  }
});

test("read-only: the calendar feeds and the Claude connector answer 410, by any method", async () => {
  const { app } = await build(true);
  for (const [method, url] of [
    ["GET", "/ical/abc/capture.ics"], ["GET", "/ical/abc/posts.ics?who=a@x.org"], ["HEAD", "/ical/abc/posts.ics"],
    ["POST", "/mcp/abc"], ["GET", "/mcp/abc"], ["DELETE", "/mcp/abc"],
  ] as const) {
    const res = await app.inject({ method, url });
    assert.equal(res.statusCode, 410, `${method} ${url}`);
    if (method !== "HEAD") assert.equal(res.body, GONE_MESSAGE, `${method} ${url}`);
  }
  // ...also when the hub's signature is enforced: these paths never had it.
  const { app: enforced } = await build(true, { AUTH_HEADER_SECRET: "s", AUTH_HEADER_ENFORCE: "1" });
  assert.equal((await enforced.inject({ method: "POST", url: "/mcp/abc", payload: {} })).statusCode, 410);
  assert.equal((await enforced.inject({ method: "GET", url: "/ical/abc/capture.ics" })).statusCode, 410);
  // The reads that hand out those links are gone with them.
  for (const key of GONE_ROUTES) {
    const res = await app.inject({ method: "GET", url: key.split(" ")[1], headers: admin });
    assert.equal(res.statusCode, 410, key);
  }
});

test("read-only: the YouTube sign-in, which stores a token on a GET, is refused", async () => {
  const { app, routes } = await build(true);
  for (const key of [...REFUSED_READS, ...GONE_ROUTES]) {
    assert.ok(routes.some((r) => `${r.method} ${r.url}` === key), `${key} is a route of this app`);
  }
  for (const key of REFUSED_READS) {
    const res = await app.inject({ method: "GET", url: key.split(" ")[1] + "?code=c&state=s", headers: admin });
    assert.equal(res.statusCode, 403, key);
    assert.equal(res.json().error, READ_ONLY_ERROR);
  }
});

test("read-only: reads still answer, and the page is told", async () => {
  const { app } = await build(true);
  const me = await app.inject({ method: "GET", url: "/api/me", headers: admin });
  assert.equal(me.statusCode, 200);
  assert.deepEqual(me.json(), { ok: true, email: "admin@x.org", name: "Admin", isAdmin: true, readOnly: true });
  assert.equal((await app.inject({ method: "GET", url: "/healthz" })).statusCode, 200);
  assert.equal((await app.inject({ method: "HEAD", url: "/healthz" })).statusCode, 200);
  const settings = await app.inject({ method: "GET", url: "/api/settings", headers: admin });
  assert.equal(settings.statusCode, 200);
  assert.equal(settings.json().ok, true);
  const media = await app.inject({ method: "GET", url: "/api/pipeline/media", headers: admin });
  assert.equal(media.statusCode, 200);
  assert.equal(media.json().ok, true);
  const rules = await app.inject({ method: "GET", url: "/api/pipeline/checklist-rules", headers: admin });
  assert.equal(rules.statusCode, 200);
  assert.equal(rules.json().ok, true);
});

test("the read-only answers, one by one", () => {
  assert.equal(readOnlyAnswer("GET", "/api/pipeline/content", "/api/pipeline/content"), null);
  assert.equal(readOnlyAnswer("head", "/healthz", "/healthz"), null);
  assert.equal(readOnlyAnswer("OPTIONS", "/api/settings", undefined), null);
  assert.deepEqual(readOnlyAnswer("POST", "/api/settings", "/api/settings"), { code: 403 });
  assert.deepEqual(readOnlyAnswer("DELETE", "/nowhere", undefined), { code: 403 });
  assert.deepEqual(readOnlyAnswer("GET", "/ical/t/capture.ics", "/ical/:token/capture.ics"), { code: 410 });
  assert.deepEqual(readOnlyAnswer("POST", "/mcp/t", "/mcp/:token"), { code: 410 });
  assert.deepEqual(readOnlyAnswer("HEAD", "/api/mcp", "/api/mcp"), { code: 410 });
  assert.deepEqual(readOnlyAnswer("GET", "/api/youtube/connect", "/api/youtube/connect"), { code: 403 });
});

test("unset: nothing is refused for being read-only, exactly as before", async () => {
  const { app } = await build(false);
  assert.equal((await app.inject({ method: "GET", url: "/api/me", headers: admin })).json().readOnly, false);
  // A save goes through and writes.
  const saved = await app.inject({ method: "POST", url: "/api/settings", headers: admin, payload: { houseVoice: "Saved while unset." } });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().ok, true);
  assert.equal(await getSetting(pool, "house_voice"), "Saved while unset.");
  // Staff changing a key still meet the administrator check, not this one.
  const staff = await app.inject({ method: "POST", url: "/api/settings", headers: { "x-auth-email": "staff@x.org" }, payload: { anthropicKey: "k" } });
  assert.equal(staff.statusCode, 403);
  assert.match(staff.json().error, /hub administrator/);
  assert.equal(staff.json().readOnly, undefined);
  // The connector's link still answers as it did: POST only.
  assert.equal((await app.inject({ method: "GET", url: "/mcp/abc" })).statusCode, 405);
});

// ── The clocks ──

function fakes(readOnly: boolean) {
  const ran: string[] = [];
  const intervals: Array<{ ms: number }> = [];
  const clock = (name: ClockName, awaitFirst = false): Clock => ({
    name, everyMs: 1000, awaitFirst, run: async () => { ran.push(name); },
  });
  const deps = {
    readOnly,
    ensureSchema: async () => { ran.push("schema"); },
    catchUp: async () => { ran.push("catch-up"); },
    clocks: [clock("recurrences", true), clock("publish-check"), clock("breeze"), clock("digest")],
    listen: async () => { ran.push("listen"); },
    onError: (e: unknown) => { throw e; },
    log: () => {},
    timers: { setInterval: (_fn: () => void, ms: number) => { intervals.push({ ms }); return { unref: () => undefined }; } },
  };
  return { ran, intervals, deps };
}

test("read-only: the server starts with no catch-up and none of the clocks", async () => {
  const { ran, intervals, deps } = fakes(true);
  const started = await start(deps);
  assert.deepEqual(started, []);
  assert.deepEqual(intervals, []);
  assert.deepEqual(ran, ["schema", "listen"]);
});

test("unset: the catch-ups and all four clocks start, as before", async () => {
  const { ran, intervals, deps } = fakes(false);
  const started = await start(deps);
  assert.deepEqual(started, ["recurrences", "publish-check", "breeze", "digest"]);
  assert.equal(intervals.length, 4);
  // Repeating posts are made before the server listens; the rest run once straight away.
  assert.deepEqual(ran.slice(0, 3), ["schema", "catch-up", "recurrences"]);
  for (const name of ["publish-check", "breeze", "digest", "listen"]) assert.ok(ran.includes(name), name);
  assert.equal(ran.at(-1), "listen");
});

test("index.ts starts the four clocks only through start(), and no Grace Notes clock is left", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  // The compiled index.js sits beside this test in dist/; its source is one level up in src/.
  const src = readFileSync(join(__dirname, "..", "src", "index.ts"), "utf8");
  assert.equal(/setInterval\(/.test(src), false, "index.ts starts no timer of its own");
  assert.equal(/gracenotes/i.test(src), false);
  for (const name of ["recurrences", "publish-check", "breeze", "digest"]) assert.ok(src.includes(`name: "${name}"`), name);
});
