import { strict as assert } from "node:assert";
import { test, before, beforeEach, after } from "node:test";
import { Pool } from "pg";
import { SCHEMA_SQL } from "./schema";
import { createContent, createEvent, dashboardGaps, getContent, listMedia } from "./pipeline/repo";
import { gatherGroupSendMedia } from "./metricool-media";
import { resolveForDraft } from "./pipeline/caption";
import { eventContext } from "./pipeline/groups";
import { applyChecklist } from "./pipeline/checklist-repo";
import { ChecklistItem } from "./pipeline/checklist";
import {
  addGroupName, addToGroup, createGroup, createGroupMedia, getGroup, groupForName, joinGroup, listGroups,
  refreshGroupDueDates, setDateTweak, takeOutOfGroup,
} from "./pipeline/groups";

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

// ── Joining, leaving, and the date switch ──────────────────────────────────

const ITEMS: ChecklistItem[] = [
  { kind: "post", title: "{event}", platforms: ["instagram"], daysBefore: 10 },
  { kind: "graphic", graphicType: "ig-feed", daysBefore: 10, forPost: 0 },
];

async function ruleEvent(name: string, date: string) {
  const ev = await createEvent(pool, { name, startDate: date });
  await applyChecklist(pool, ev.id, ITEMS, { name, date, ownerEmail: "" }, "t@x");
  return ev;
}

async function join(groupId: string, eventId: string, today = "2026-12-01") {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await joinGroup(c, groupId, eventId, "name", today);
    await c.query("COMMIT");
  } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
}

/** Graphics on the event itself or on its posts. */
async function eventGraphics(eventId: string) {
  return (await pool.query(
    `SELECT * FROM media_assets WHERE event_id = $1 OR content_item_id IN (SELECT id FROM content_items WHERE event_id = $1)
      ORDER BY id`, [eventId])).rows;
}
const groupGraphics = async (groupId: string) =>
  (await pool.query("SELECT * FROM media_assets WHERE group_id = $1 ORDER BY created_at", [groupId])).rows;
const count = async (t: string) => Number((await pool.query(`SELECT count(*) FROM ${t}`)).rows[0].count);
const postCount = async (eventId: string) =>
  Number((await pool.query("SELECT count(*) FROM content_items WHERE event_id = $1", [eventId])).rows[0].count);

test("joining moves the first graphic to the group and removes the rest", async () => {
  const g = await createGroup(pool, "Men's Breakfast");
  const a = await ruleEvent("Men's Breakfast", "2026-12-10");
  const b = await ruleEvent("Men's Breakfast", "2027-01-14");
  await join(g.id, a.id);
  await join(g.id, b.id);
  const gm = await groupGraphics(g.id);
  assert.equal(gm.length, 1);
  assert.equal(gm[0].graphic_type, "ig-feed");
  assert.equal((await eventGraphics(a.id)).length, 0);
  assert.equal((await eventGraphics(b.id)).length, 0);
  assert.equal(await postCount(a.id), 1);
  assert.equal(await postCount(b.id), 1);
  assert.equal(await count("media_assets"), 1);
  const ev = (await pool.query("SELECT group_id, group_source FROM events WHERE id = $1", [b.id])).rows[0];
  assert.equal(ev.group_id, g.id);
  assert.equal(ev.group_source, "name");
});

test("a touched graphic moves to a group that lacks its type", async () => {
  const g = await createGroup(pool, "Men's Breakfast");
  const a = await ruleEvent("Men's Breakfast", "2026-12-10");
  const [m] = await eventGraphics(a.id);
  await pool.query("UPDATE media_assets SET file_link = 'https://x/file.png', status = 'edited' WHERE id = $1", [m.id]);
  await join(g.id, a.id);
  const row = (await pool.query("SELECT * FROM media_assets WHERE id = $1", [m.id])).rows[0];
  assert.equal(row.group_id, g.id);
  assert.equal(row.event_id, null);
  assert.equal(row.content_item_id, null);
  assert.equal(row.file_link, "https://x/file.png");
  assert.equal(row.status, "edited");
});

test("a touched graphic stays when the group already has one", async () => {
  const g = await createGroup(pool, "Men's Breakfast");
  const a = await ruleEvent("Men's Breakfast", "2026-12-10");
  const b = await ruleEvent("Men's Breakfast", "2027-01-14");
  const [mb] = await eventGraphics(b.id);
  await pool.query("UPDATE media_assets SET notes = 'use the blue one' WHERE id = $1", [mb.id]);
  await join(g.id, a.id);
  await join(g.id, b.id);
  const still = await eventGraphics(b.id);
  assert.equal(still.length, 1);
  assert.equal(still[0].id, mb.id);
  assert.equal(still[0].notes, "use the blue one");
  assert.equal((await groupGraphics(g.id)).length, 1);
});

test("the group graphic is due before the next upcoming date", async () => {
  const g = await createGroup(pool, "Men's Breakfast");
  const a = await ruleEvent("Men's Breakfast", "2026-11-20");
  const b = await ruleEvent("Men's Breakfast", "2026-12-20");
  await join(g.id, a.id);
  await join(g.id, b.id);
  let [gm] = await groupGraphics(g.id);
  assert.equal(gm.gather_date, "2026-12-10");
  const c = await createEvent(pool, { name: "Men's Breakfast", startDate: "2027-01-20" });
  await join(g.id, c.id, "2026-12-21");
  await refreshGroupDueDates(pool, g.id, "2026-12-21");
  [gm] = await groupGraphics(g.id);
  assert.equal(gm.gather_date, "2027-01-10");
  // A done graphic is made once; its date no longer moves.
  await pool.query("UPDATE media_assets SET status = 'edited', gather_date = '2027-01-10' WHERE id = $1", [gm.id]);
  await refreshGroupDueDates(pool, null, "2027-01-21");
  [gm] = await groupGraphics(g.id);
  assert.equal(gm.gather_date, "2027-01-10");
  assert.equal(gm.status, "edited");
});

test("a later date whose rule asks earlier raises an untouched group graphic", async () => {
  const g = await createGroup(pool, "Men's Breakfast");
  const a = await ruleEvent("Men's Breakfast", "2026-12-20");
  await join(g.id, a.id);
  const b = await createEvent(pool, { name: "Men's Breakfast", startDate: "2027-01-14" });
  await applyChecklist(pool, b.id, [{ kind: "graphic", graphicType: "ig-feed", daysBefore: 15 }],
    { name: b.name, date: "2027-01-14", ownerEmail: "" }, "t@x");
  await join(g.id, b.id);
  const [gm] = await groupGraphics(g.id);
  assert.equal(gm.rule_days_before, 15);
  assert.equal(gm.gather_date, "2026-12-05");
});

test("date switch adds and removes date tasks", async () => {
  const g = await createGroup(pool, "Men's Breakfast");
  const past = await ruleEvent("Men's Breakfast", "2026-11-20");
  const a = await ruleEvent("Men's Breakfast", "2026-12-20");
  const b = await ruleEvent("Men's Breakfast", "2027-01-14");
  for (const e of [past, a, b]) await join(g.id, e.id);
  const on = await setDateTweak(pool, g.id, true, "2026-12-01");
  assert.ok(on.ok);
  assert.equal((await eventGraphics(past.id)).length, 0);
  for (const [e, due] of [[a, "2026-12-10"], [b, "2027-01-04"]] as const) {
    const ms = await eventGraphics(e.id);
    assert.equal(ms.length, 1);
    assert.equal(ms[0].date_tweak, true);
    assert.equal(ms[0].event_id, e.id);
    assert.equal(ms[0].description, "Update the date on the graphic");
    assert.equal(ms[0].graphic_type, "ig-feed");
    assert.equal(ms[0].rule_days_before, 10);
    assert.equal(ms[0].gather_date, due);
    assert.equal(ms[0].status, "scheduled");
  }
  // Turning it on again adds nothing more.
  assert.ok((await setDateTweak(pool, g.id, true, "2026-12-01")).ok);
  assert.equal((await eventGraphics(a.id)).length, 1);
  const [noted] = await eventGraphics(b.id);
  await pool.query("UPDATE media_assets SET notes = 'done the date' WHERE id = $1", [noted.id]);
  const off = await setDateTweak(pool, g.id, false, "2026-12-01");
  assert.ok(off.ok);
  assert.equal((await eventGraphics(a.id)).length, 0);
  const left = await eventGraphics(b.id);
  assert.deepEqual(left.map((m) => m.id), [noted.id]);
  assert.equal((await groupGraphics(g.id)).length, 1);
  assert.equal((await getGroup(pool, g.id)).ok && (await getGroup(pool, g.id) as any).value.group.dateTweak, false);
});

test("joining with the switch on keeps a date task instead of deleting", async () => {
  const g = await createGroup(pool, "Men's Breakfast");
  const a = await ruleEvent("Men's Breakfast", "2026-12-20");
  const b = await ruleEvent("Men's Breakfast", "2027-01-14");
  await join(g.id, a.id);
  await join(g.id, b.id);
  assert.ok((await setDateTweak(pool, g.id, true, "2026-12-01")).ok);
  const c = await ruleEvent("Men's Breakfast", "2027-02-11");
  const [orig] = await eventGraphics(c.id);
  await join(g.id, c.id);
  const ms = await eventGraphics(c.id);
  assert.equal(ms.length, 1);
  assert.equal(ms[0].id, orig.id);
  assert.equal(ms[0].date_tweak, true);
  assert.equal(ms[0].event_id, c.id);
  assert.equal(ms[0].content_item_id, null);
  assert.equal(ms[0].description, "Update the date on the graphic");
  assert.equal((await groupGraphics(g.id)).length, 1);
});

test("takeOutOfGroup marks the event excluded", async () => {
  const g = await createGroup(pool, "Men's Breakfast");
  const a = await ruleEvent("Men's Breakfast", "2026-12-20");
  const b = await ruleEvent("Men's Breakfast", "2027-01-14");
  await join(g.id, a.id);
  await join(g.id, b.id);
  const before = await groupGraphics(g.id);
  const r = await takeOutOfGroup(pool, a.id);
  assert.ok(r.ok);
  const ev = (await pool.query("SELECT group_id, group_excluded FROM events WHERE id = $1", [a.id])).rows[0];
  assert.equal(ev.group_id, null);
  assert.equal(ev.group_excluded, true);
  assert.deepEqual(await groupGraphics(g.id), before);
  assert.equal((await eventGraphics(a.id)).length, 0);
  assert.equal((await takeOutOfGroup(pool, "nope")).ok, false);
});

test("addToGroup with a different name adds an extra name; a clash is refused", async () => {
  const g = await createGroup(pool, "Men's Breakfast");
  const e = await ruleEvent("Mens Breakfast March", "2027-03-11");
  const r = await addToGroup(pool, e.id, { groupId: g.id }, "2026-12-01");
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.ok(r.value.names.includes("mens breakfast march"));
  const ev = (await pool.query("SELECT group_id, group_source FROM events WHERE id = $1", [e.id])).rows[0];
  assert.equal(ev.group_id, g.id);
  assert.equal(ev.group_source, "hand");
  assert.equal((await groupGraphics(g.id)).length, 1);

  const other = await createGroup(pool, "Youth Night");
  const y = await ruleEvent("Youth Night", "2027-01-08");
  const clash = await addToGroup(pool, y.id, { groupId: g.id }, "2026-12-01");
  assert.equal(clash.ok, false);
  assert.ok(!clash.ok && clash.error.includes("Youth Night"));
  const yev = (await pool.query("SELECT group_id FROM events WHERE id = $1", [y.id])).rows[0];
  assert.equal(yev.group_id, null);
  assert.equal((await eventGraphics(y.id)).length, 1);
  assert.ok(!(await getGroup(pool, g.id) as any).value.group.names.includes("youth night"));
  assert.ok(other.id);
});

test("addToGroup with a new name starts a group; a taken name is refused", async () => {
  const e = await ruleEvent("Prayer Walk", "2026-12-12");
  const r = await addToGroup(pool, e.id, { newName: "Prayer Walks" }, "2026-12-01");
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(r.value.name, "Prayer Walks");
  assert.deepEqual(r.value.names, ["prayer walk", "prayer walks"]);
  assert.equal((await groupGraphics(r.value.id)).length, 1);

  const f = await ruleEvent("Something Else", "2026-12-13");
  const groups = await count("event_groups");
  const taken = await addToGroup(pool, f.id, { newName: "prayer  WALKS" }, "2026-12-01");
  assert.equal(taken.ok, false);
  assert.ok(!taken.ok && taken.error.includes("Prayer Walks"));
  assert.equal(await count("event_groups"), groups);
  assert.equal((await pool.query("SELECT group_id FROM events WHERE id = $1", [f.id])).rows[0].group_id, null);
});

test("createGroup refuses a name another group already has", async () => {
  await createGroup(pool, "Alpha Night");
  await assert.rejects(createGroup(pool, " alpha night "), /Alpha Night/);
  assert.equal(await count("event_groups"), 1);
});

// ── Task 4: group graphics in reminders, Claude, drafting and posts ──────────
async function grouped(name: string, start = "2026-12-10", o: { details?: string; notes?: string; archived?: boolean } = {}) {
  const g = await createGroup(pool, name);
  if (o.details) await pool.query("UPDATE event_groups SET details = $2 WHERE id = $1", [g.id, o.details]);
  const e = await createEvent(pool, { name, startDate: start, notes: o.notes ?? "", archived: o.archived });
  await pool.query("UPDATE events SET group_id = $2 WHERE id = $1", [e.id, g.id]);
  return { g, e };
}

test("listMedia for an event includes its group's graphics; a groupId filter finds them", async () => {
  const { g, e } = await grouped("Men's Breakfast");
  const other = await createEvent(pool, { name: "Other" });
  const m = await createGroupMedia(pool, g.id, { description: "IG feed", type: "graphic", graphicType: "ig-feed" });
  assert.ok(m.ok);
  assert.deepEqual((await listMedia(pool, { eventId: e.id })).map((x) => x.id), [m.value.media.id]);
  assert.deepEqual(await listMedia(pool, { eventId: other.id }), []);
  assert.deepEqual((await listMedia(pool, { groupId: g.id })).map((x) => x.groupName), ["Men's Breakfast"]);
});

test("group media in unfiltered lists drop out once every event in the group is archived", async () => {
  const { g, e } = await grouped("Gone Group");
  const m = await createGroupMedia(pool, g.id, { description: "IG feed", type: "graphic" });
  assert.ok(m.ok);
  assert.equal((await listMedia(pool, {})).length, 1);
  await pool.query("UPDATE events SET archived = true WHERE id = $1", [e.id]);
  assert.equal((await listMedia(pool, {})).length, 0);
});

test("a grouped event's post with no media of its own is not in no-media when the group has a graphic", async () => {
  const { g, e } = await grouped("Breakfast");
  const p = await createContent(pool, { title: "Breakfast post", eventId: e.id, publishDate: "2026-12-08" }, "t@x");
  assert.ok(p.ok);
  const ids = async () => (await dashboardGaps(pool, "2026-12-01")).gaps.find((x) => x.key === "no-media")!.ids;
  assert.ok((await ids()).includes(p.value.id));
  await createGroupMedia(pool, g.id, { description: "IG feed", type: "graphic" });
  assert.ok(!(await ids()).includes(p.value.id));
});

test("an overdue group graphic is a gap while the group has an upcoming event, and not after", async () => {
  const { g, e } = await grouped("Breakfast", "2026-12-10");
  const m = await createGroupMedia(pool, g.id, { description: "IG feed", type: "graphic", gatherDate: "2026-11-28" });
  assert.ok(m.ok);
  const overdue = async () => (await dashboardGaps(pool, "2026-12-01")).gaps.find((x) => x.key === "overdue-media")!.ids;
  assert.ok((await overdue()).includes(m.value.media.id));
  await pool.query("UPDATE events SET start_date = '2026-11-20' WHERE id = $1", [e.id]);
  assert.ok(!(await overdue()).includes(m.value.media.id));
});

test("a post's detail lists the group's graphics apart from its own media", async () => {
  const { g, e } = await grouped("Breakfast");
  const p = await createContent(pool, { title: "Post", eventId: e.id, publishDate: "2026-12-08" }, "t@x");
  assert.ok(p.ok);
  await createGroupMedia(pool, g.id, { description: "IG feed", type: "graphic" });
  const d = await getContent(pool, p.value.id);
  assert.ok(d.ok);
  assert.equal(d.value.media.length, 0);
  assert.deepEqual(d.value.groupMedia.map((x) => x.groupName), ["Breakfast"]);
});

test("eventContext puts group details, a blank line, then the event's notes", () => {
  assert.equal(eventContext("Shared details", "Event notes"), "Shared details\n\nEvent notes");
  assert.equal(eventContext("Shared details", ""), "Shared details");
  assert.equal(eventContext("", "Event notes"), "Event notes");
  assert.equal(eventContext("  ", " "), "");
});

test("resolveForDraft uses group details then event notes", async () => {
  const { e } = await grouped("Breakfast", "2026-12-10", { details: "Shared details", notes: "Event notes" });
  const req = { eventId: e.id, contentItemId: null, drafting: {}, sourceRef: null, publishDate: null } as any;
  assert.equal((await resolveForDraft(pool, req)).effective.context, "Shared details\n\nEvent notes");
  await pool.query("UPDATE events SET notes = '' WHERE id = $1", [e.id]);
  assert.equal((await resolveForDraft(pool, req)).effective.context, "Shared details");
});

test("a post with no file of its own gets the group graphic's file when it is sent", async () => {
  const { g, e } = await grouped("Breakfast");
  const p = await createContent(pool, { title: "Post", eventId: e.id, publishDate: "2026-12-08" }, "t@x");
  assert.ok(p.ok);
  assert.deepEqual(await gatherGroupSendMedia(pool, p.value.id), []);
  await createGroupMedia(pool, g.id, { description: "no file yet", type: "graphic" });
  await createGroupMedia(pool, g.id, { description: "IG feed", type: "graphic", fileLink: "https://media.example/a.jpg", fileType: "image", fileName: "a.jpg" });
  await createGroupMedia(pool, g.id, { description: "From approvals", type: "graphic", approvalId: 42, approvalTitle: "Flyer" });
  const picks = await gatherGroupSendMedia(pool, p.value.id);
  assert.deepEqual(picks, [{ imageUrl: "https://media.example/a.jpg" }, { approvedImageId: "42" }]);
});
