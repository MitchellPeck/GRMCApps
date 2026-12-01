import { strict as assert } from "node:assert";
import { test, before, beforeEach, after } from "node:test";
import { Pool } from "pg";
import { SCHEMA_SQL } from "./schema";
import { createEvent } from "./pipeline/repo";
import { addGroupName, createGroup, createGroupMedia, getGroup, groupForName, listGroups } from "./pipeline/groups";

const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });

before(async () => {
  await pool.query("DROP TABLE IF EXISTS gn_letter_reviews, gn_reminders, gn_pieces, gn_issues, gn_section_owners, gn_sections, gn_contributors, metricool_links, media_assets, content_items, recurrences, events, breeze_links, breeze_series, checklist_rules, event_group_names, event_groups CASCADE");
  await pool.query(SCHEMA_SQL);
});
beforeEach(async () => {
  await pool.query("TRUNCATE media_assets, content_items, events, event_group_names, event_groups CASCADE");
});
after(async () => { await pool.end(); });

test("a group owns its names and a graphic", async () => {
  const g = await createGroup(pool, "Men's  Breakfast");
  assert.deepEqual(g.names, ["men's breakfast"]);
  const m = await createGroupMedia(pool, g.id, { description: "IG feed", type: "graphic", graphicType: "ig-feed" });
  assert.ok(m.ok, m.ok ? "" : m.error);
  const got = await getGroup(pool, g.id);
  assert.ok(got.ok);
  assert.equal(got.value.media.length, 1);
  assert.equal(got.value.media[0].groupId, g.id);
  assert.equal(got.value.media[0].groupName, "Men's  Breakfast");
  assert.equal(got.value.media[0].onEvent, false);
});

test("a media row has exactly one owner", async () => {
  const g = await createGroup(pool, "A");
  const e = await createEvent(pool, { name: "E" });
  await assert.rejects(pool.query(
    "INSERT INTO media_assets (event_id, group_id, description) VALUES ($1,$2,'x')", [e.id, g.id]));
  await assert.rejects(pool.query("INSERT INTO media_assets (description) VALUES ('x')"));
});

test("addGroupName refuses a name another group has", async () => {
  const a = await createGroup(pool, "Alpha Night");
  const b = await createGroup(pool, "Beta");
  const r = await addGroupName(pool, b.id, "alpha  NIGHT");
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.error.includes("Alpha Night"));
  assert.equal(a.names.length, 1);
});

test("groupForName picks the oldest group", async () => {
  const a = await createGroup(pool, "Older");
  await createGroup(pool, "Newer");
  assert.equal(await groupForName(pool, "  OLDER "), a.id);
  assert.equal(await groupForName(pool, "nothing"), null);
  const r = await addGroupName(pool, a.id, "Shared Extra");
  assert.ok(r.ok);
  assert.equal(await groupForName(pool, "shared extra"), a.id);
});

test("listGroups hides groups with no live events", async () => {
  const empty = await createGroup(pool, "Empty");
  const live = await createGroup(pool, "Live");
  const arch = await createGroup(pool, "Archived");
  const e1 = await createEvent(pool, { name: "L1", startDate: "2026-12-05" });
  const e2 = await createEvent(pool, { name: "L2", startDate: "2026-11-01" });
  const e3 = await createEvent(pool, { name: "A1", startDate: "2026-12-06", archived: true });
  await pool.query("UPDATE events SET group_id = $1 WHERE id = ANY($2)", [live.id, [e1.id, e2.id]]);
  await pool.query("UPDATE events SET group_id = $1 WHERE id = $2", [arch.id, e3.id]);
  const list = await listGroups(pool, "2026-12-01");
  assert.deepEqual(list.map((g) => g.id), [live.id]);
  assert.equal(list[0].eventCount, 2);
  assert.equal(list[0].nextDate, "2026-12-05");
  assert.ok(!list.some((g) => g.id === empty.id));
});
