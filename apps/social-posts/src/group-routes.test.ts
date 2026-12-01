import { strict as assert } from "node:assert";
import { test, before, after, beforeEach } from "node:test";
import Fastify, { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { SCHEMA_SQL } from "./schema";
import { pipelineRoutes } from "./routes/pipeline";
import { createEvent } from "./pipeline/repo";

const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
let app: FastifyInstance;

before(async () => {
  await pool.query("DROP TABLE IF EXISTS event_group_names, event_groups, gn_letter_reviews, gn_reminders, gn_pieces, gn_issues, gn_section_owners, gn_sections, gn_contributors, metricool_links, media_assets, content_items, recurrences, events, breeze_links, breeze_series, checklist_rules CASCADE");
  await pool.query(SCHEMA_SQL);
  app = Fastify();
  await app.register(pipelineRoutes, { db: pool, fetchFn: fetch });
  await app.ready();
});
beforeEach(async () => { await pool.query("TRUNCATE media_assets, content_items, events, event_group_names, event_groups CASCADE"); });
after(async () => { await app.close(); await pool.end(); });

const call = async (method: any, url: string, payload?: object) =>
  (await app.inject({ method, url, payload, headers: { "x-auth-email": "me@x.org" } })).json() as any;

test("group a event by a new name, read it, edit it, take the event out", async () => {
  const ev = await createEvent(pool, { name: "Men's Breakfast", startDate: "2099-01-10" });
  const joined = await call("POST", `/api/pipeline/events/${ev.id}/group`, { newName: "Men's Breakfast" });
  assert.ok(joined.ok, joined.error);
  const gid = joined.group.id;
  assert.equal((await call("GET", "/api/pipeline/groups")).groups.length, 1);
  const got = await call("GET", `/api/pipeline/groups/${gid}`);
  assert.equal(got.events.length, 1);
  assert.equal(got.group.name, "Men's Breakfast");
  const patched = await call("PATCH", `/api/pipeline/groups/${gid}`, { name: "Men's Breakfast Series", details: "Free, 8am" });
  assert.ok(patched.ok, patched.error);
  assert.equal(patched.group.details, "Free, 8am");
  const named = await call("POST", `/api/pipeline/groups/${gid}/names`, { name: "Men's Brunch" });
  assert.ok(named.ok, named.error);
  assert.equal(named.group.names.length, 2);
  assert.equal((await call("POST", `/api/pipeline/groups/${gid}/names`, { name: "  " })).ok, false);
  const out = await call("DELETE", `/api/pipeline/events/${ev.id}/group`);
  assert.ok(out.ok, out.error);
  assert.equal((await call("GET", `/api/pipeline/groups/${gid}`)).events.length, 0);
});

test("a name another group answers to is refused in plain words", async () => {
  const a = await createEvent(pool, { name: "Choir", startDate: "2099-01-10" });
  const b = await createEvent(pool, { name: "Other", startDate: "2099-01-11" });
  assert.ok((await call("POST", `/api/pipeline/events/${a.id}/group`, { newName: "Choir" })).ok);
  const clash = await call("POST", `/api/pipeline/events/${b.id}/group`, { newName: "Choir" });
  assert.equal(clash.ok, false);
  assert.ok(clash.error);
  assert.equal((await call("POST", `/api/pipeline/events/${b.id}/group`, {})).ok, false);
  assert.equal((await call("GET", "/api/pipeline/groups/00000000-0000-0000-0000-000000000000")).ok, false);
});

test("group graphics and the date switch", async () => {
  const ev = await createEvent(pool, { name: "Breakfast", startDate: "2099-01-10" });
  const gid = (await call("POST", `/api/pipeline/events/${ev.id}/group`, { newName: "Breakfast" })).group.id;
  const m = await call("POST", `/api/pipeline/groups/${gid}/media`, { description: "Feed graphic", type: "graphic", graphicType: "ig-feed" });
  assert.ok(m.ok, m.error);
  assert.equal(m.media.groupId, gid);
  const listed = await call("GET", `/api/pipeline/media?groupId=${gid}`);
  assert.ok(listed.ok, listed.error);
  assert.equal(listed.media.length, 1);
  const on = await call("PATCH", `/api/pipeline/groups/${gid}`, { dateTweak: true });
  assert.ok(on.ok, on.error);
  assert.equal(on.group.dateTweak, true);
  const tasks = (await pool.query("SELECT 1 FROM media_assets WHERE event_id = $1 AND date_tweak", [ev.id])).rowCount;
  assert.equal(tasks, 1);
  assert.equal((await call("PATCH", `/api/pipeline/groups/${gid}`, { dateTweak: "yes" })).ok, false);
});

test("a name can be removed from a group", async () => {
  const ev = await createEvent(pool, { name: "Breakfast", startDate: "2099-01-10" });
  const gid = (await call("POST", `/api/pipeline/events/${ev.id}/group`, { newName: "Breakfast" })).group.id;
  assert.ok((await call("POST", `/api/pipeline/groups/${gid}/names`, { name: "Brunch" })).ok);
  const r = await call("DELETE", `/api/pipeline/groups/${gid}/names/${encodeURIComponent("brunch")}`);
  assert.ok(r.ok, r.error);
  assert.deepEqual(r.group.names, ["breakfast"]);
  const last = await call("DELETE", `/api/pipeline/groups/${gid}/names/breakfast`);
  assert.ok(last.ok, last.error);
  assert.deepEqual(last.group.names, []);
  assert.equal((await call("DELETE", `/api/pipeline/groups/${gid}/names/nothing`)).ok, false);
});
