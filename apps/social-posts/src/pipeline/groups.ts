// Event groups: events that recur irregularly share one graphic per type and
// shared details. A group owns the names it answers to (normalised by matchKey).
import { Pool, PoolClient } from "pg";
import { matchKey } from "./breeze-dedupe";
import { EventRow, MediaRow, eventOf, mediaOf, MEDIA_SELECT, getMediaRow, createEventMedia, refreshGroupDueDates } from "./repo";
import { MediaInput, Result, resolveMediaStatus } from "./rules";

type Db = Pool | PoolClient;
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

export interface GroupRow { id: string; name: string; details: string; dateTweak: boolean; names: string[]; createdAt: string }

const GROUP_SELECT = `
  SELECT g.*, (SELECT COALESCE(array_agg(n.name_key ORDER BY n.name_key), '{}') FROM event_group_names n WHERE n.group_id = g.id) AS names
    FROM event_groups g`;

function groupOf(r: any): GroupRow {
  return {
    id: r.id, name: r.name, details: r.details, dateTweak: !!r.date_tweak, names: r.names ?? [],
    createdAt: new Date(r.created_at).toISOString(),
  };
}

async function loadGroup(db: Db, id: string): Promise<GroupRow | null> {
  const r = await db.query(`${GROUP_SELECT} WHERE g.id = $1`, [id]);
  return r.rowCount ? groupOf(r.rows[0]) : null;
}

/** The group that already answers to this name, if any (oldest first). */
async function nameOwner(db: Db, name: string): Promise<{ id: string; name: string } | null> {
  const r = await db.query(
    `SELECT g.id, g.name FROM event_group_names n JOIN event_groups g ON g.id = n.group_id
      WHERE n.name_key = $1 ORDER BY g.created_at, g.id LIMIT 1`, [matchKey(name)]);
  return r.rowCount ? r.rows[0] : null;
}
const nameTaken = (owner: { name: string }) => `That name already belongs to the group “${owner.name}”.`;

/** Throws (with a plain message) rather than make a group that answers to no name. */
export async function createGroup(db: Db, name: string): Promise<GroupRow> {
  if (!matchKey(name)) throw new Error("Give the group a name.");
  const owner = await nameOwner(db, name);
  if (owner) throw new Error(nameTaken(owner));
  const r = await db.query("INSERT INTO event_groups (name) VALUES ($1) RETURNING id", [name]);
  const id: string = r.rows[0].id;
  // No ON CONFLICT: a name claimed meanwhile fails here instead of leaving a nameless group.
  await db.query("INSERT INTO event_group_names (group_id, name_key) VALUES ($1, $2)", [id, matchKey(name)]);
  return (await loadGroup(db, id))!;
}

export async function getGroup(db: Db, id: string): Promise<Result<{ group: GroupRow; events: EventRow[]; media: MediaRow[] }>> {
  const group = await loadGroup(db, id);
  if (!group) return fail("Group not found.");
  const ev = await db.query(
    `SELECT e.*, (SELECT COALESCE(array_agg(DISTINCT l.calendar_id ORDER BY l.calendar_id), '{}') FROM breeze_links l WHERE l.event_id = e.id) AS breeze_calendar_ids,
            g.name AS group_name, g.details AS group_details
       FROM events e JOIN event_groups g ON g.id = e.group_id
      WHERE e.group_id = $1 ORDER BY e.start_date NULLS LAST, e.created_at`, [id]);
  const media = await db.query(`${MEDIA_SELECT} WHERE ma.group_id = $1 ORDER BY ma.created_at`, [id]);
  return { ok: true, value: { group, events: ev.rows.map(eventOf), media: media.rows.map(mediaOf) } };
}

/** Groups with at least one live event; nextDate is the earliest live start on or after `today`. */
export async function listGroups(db: Db, today: string): Promise<Array<GroupRow & { eventCount: number; nextDate: string | null }>> {
  const r = await db.query(
    `SELECT g.*, (SELECT COALESCE(array_agg(n.name_key ORDER BY n.name_key), '{}') FROM event_group_names n WHERE n.group_id = g.id) AS names,
            (SELECT count(*) FROM events e WHERE e.group_id = g.id AND NOT e.archived)::int AS event_count,
            (SELECT min(e.start_date) FROM events e WHERE e.group_id = g.id AND NOT e.archived AND e.start_date >= $1) AS next_date
       FROM event_groups g
      WHERE EXISTS (SELECT 1 FROM events e WHERE e.group_id = g.id AND NOT e.archived)
      ORDER BY lower(g.name), g.created_at`, [today]);
  return r.rows.map((x) => ({ ...groupOf(x), eventCount: Number(x.event_count), nextDate: x.next_date ?? null }));
}

export async function updateGroup(db: Db, id: string, patch: { name?: string; details?: string }): Promise<Result<GroupRow>> {
  const vals: unknown[] = [];
  const sets: string[] = [];
  if (patch.name !== undefined) {
    if (!patch.name.trim()) return fail("Give the group a name.");
    vals.push(patch.name.trim()); sets.push(`name = $${vals.length}`);
  }
  if (patch.details !== undefined) { vals.push(patch.details); sets.push(`details = $${vals.length}`); }
  if (sets.length) {
    vals.push(id);
    const r = await db.query(`UPDATE event_groups SET ${sets.join(", ")} WHERE id = $${vals.length}`, vals);
    if (!r.rowCount) return fail("Group not found.");
  }
  const g = await loadGroup(db, id);
  return g ? { ok: true, value: g } : fail("Group not found.");
}

export async function addGroupName(db: Db, id: string, name: string): Promise<Result<true>> {
  if (!(await loadGroup(db, id))) return fail("Group not found.");
  const key = matchKey(name);
  if (!key) return fail("Give a name.");
  const r = await db.query(
    `SELECT g.id, g.name FROM event_group_names n JOIN event_groups g ON g.id = n.group_id WHERE n.name_key = $1`, [key]);
  if (r.rowCount && r.rows[0].id !== id) return fail(`That name already belongs to the group “${r.rows[0].name}”.`);
  await db.query("INSERT INTO event_group_names (group_id, name_key) VALUES ($1, $2) ON CONFLICT DO NOTHING", [id, key]);
  return { ok: true, value: true };
}

export async function groupForName(db: Db, name: string): Promise<string | null> {
  return (await nameOwner(db, name))?.id ?? null;
}

/** A graphic shared by every event in the group. Always a thing to collect. */
export async function createGroupMedia(db: Db, groupId: string, input: MediaInput): Promise<Result<{ media: MediaRow }>> {
  if (!groupId || !(await loadGroup(db, groupId))) return fail("Group not found.");
  const status = resolveMediaStatus({ status: "needed", gatherDate: null, fileLink: "", approvalId: null }, input);
  if (!status.ok) return status;
  const r = await db.query(
    `INSERT INTO media_assets (group_id, description, type, gather_date, gather_location, assignee_email, status,
                               file_link, notes, approval_id, approval_title, file_name, file_type, kind, position, graphic_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'collect',0,$14) RETURNING id`,
    [groupId, input.description, input.type || "graphic", input.gatherDate ?? null,
     input.gatherLocation || "", input.assigneeEmail || "", status.value, input.fileLink || "", input.notes || "",
     input.approvalId ?? null, input.approvalTitle || "", input.fileName || "", input.fileType || "",
     input.graphicType ?? null],
  );
  return { ok: true, value: { media: (await getMediaRow(db, r.rows[0].id))! } };
}

// ── Joining, leaving, and the "update the date" switch ─────────────────────

/**
 * Hand actions take the Breeze sync's lock first. The sync joins many events in
 * one transaction (event → group → media), so without this a hand action locking
 * the same rows in another order could deadlock with it; with it they take turns.
 */
const SYNC_LOCK = "SELECT pg_advisory_xact_lock(hashtext('breeze_sync'))";

export const DATE_TWEAK_DESCRIPTION = "Update the date on the graphic";

/**
 * A graphic nobody has worked on: made by a rule and left as the rule made it.
 * Only these are ever removed. Check it after the rows are locked FOR UPDATE.
 */
export const UNTOUCHED = (a: string) => `(
  ${a}.rule_days_before IS NOT NULL AND ${a}.kind <> 'attachment' AND ${a}.status IN ('needed','scheduled')
  AND NOT ${a}.due_edited AND ${a}.file_link = '' AND ${a}.notes = '' AND ${a}.assignee_email = ''
  AND ${a}.gather_location = '' AND ${a}.approval_id IS NULL)`;

/** Rows of the event's graphics (its own and its posts'), plus the group's. */
const EVENT_MEDIA = `(ma.event_id = $1 OR ma.content_item_id IN (SELECT id FROM content_items WHERE event_id = $1))`;

/**
 * Puts the event in the group, inside the caller's transaction. Its rule-made
 * graphics go to the group (one per type), become its "update the date" task,
 * or are removed if untouched; a graphic someone worked on is never removed.
 */
export async function joinGroup(c: PoolClient, groupId: string, eventId: string, source: "name" | "hand", today: string): Promise<void> {
  // Lock first (events, then the group, then media by id) so an edit saved
  // meanwhile is waited for and then seen by the checks below.
  const ev = (await c.query("SELECT id, start_date FROM events WHERE id = $1 FOR UPDATE", [eventId])).rows[0];
  if (!ev) throw new Error("Event not found.");
  const grp = (await c.query("SELECT id, date_tweak FROM event_groups WHERE id = $1 FOR UPDATE", [groupId])).rows[0];
  if (!grp) throw new Error("Group not found.");
  await c.query(
    `SELECT 1 FROM media_assets ma WHERE ${EVENT_MEDIA} OR ma.group_id = $2 ORDER BY ma.id FOR UPDATE`, [eventId, groupId]);

  await c.query("UPDATE events SET group_id = $2, group_source = $3, group_excluded = false WHERE id = $1",
    [eventId, groupId, source]);

  const upcoming = !!ev.start_date && ev.start_date >= today;
  // Date tasks already on the event are left as they are.
  const rows = (await c.query(
    `SELECT ma.id, ma.graphic_type, ma.rule_days_before, ${UNTOUCHED("ma")} AS untouched
       FROM media_assets ma
      WHERE ${EVENT_MEDIA} AND ma.rule_days_before IS NOT NULL AND ma.kind <> 'attachment'
        AND ma.graphic_type IS NOT NULL AND NOT ma.date_tweak
      ORDER BY ma.gather_date NULLS LAST, ma.id`, [eventId])).rows;

  for (const m of rows) {
    const shared = (await c.query(
      `SELECT ma.id, ma.rule_days_before, ${UNTOUCHED("ma")} AS untouched FROM media_assets ma
        WHERE ma.group_id = $1 AND ma.graphic_type = $2 ORDER BY ma.created_at, ma.id LIMIT 1`,
      [groupId, m.graphic_type])).rows[0];
    if (!shared) {
      await c.query(
        "UPDATE media_assets SET group_id = $2, event_id = NULL, content_item_id = NULL, date_tweak = false WHERE id = $1",
        [m.id, groupId]);
      continue;
    }
    if (!m.untouched) continue; // worked on: stays where it is, as it is
    // The earliest due date wins: a date whose rule asks earlier pulls an untouched group graphic earlier.
    if (shared.untouched && m.rule_days_before > shared.rule_days_before) {
      await c.query("UPDATE media_assets SET rule_days_before = $2 WHERE id = $1", [shared.id, m.rule_days_before]);
    }
    const hasTweak = (await c.query(
      "SELECT 1 FROM media_assets WHERE event_id = $1 AND date_tweak AND graphic_type = $2 LIMIT 1",
      [eventId, m.graphic_type])).rowCount;
    if (grp.date_tweak && upcoming && !hasTweak) {
      await c.query(
        `UPDATE media_assets SET event_id = $2, content_item_id = NULL, date_tweak = true, description = $3 WHERE id = $1`,
        [m.id, eventId, DATE_TWEAK_DESCRIPTION]);
    } else {
      await c.query(`DELETE FROM media_assets ma WHERE ma.id = $1 AND ${UNTOUCHED("ma")}`, [m.id]);
    }
  }
  await refreshGroupDueDates(c, groupId, today);
}

/** By hand: put the event in a group (an existing one, or a new one with this name). */
export async function addToGroup(
  db: Pool, eventId: string, target: { groupId: string } | { newName: string }, today: string,
): Promise<Result<GroupRow>> {
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    await c.query(SYNC_LOCK);
    const ev = (await c.query("SELECT id, name FROM events WHERE id = $1 FOR UPDATE", [eventId])).rows[0];
    if (!ev) { await c.query("ROLLBACK"); return fail("Event not found."); }
    const refuse = async (error: string) => { await c.query("ROLLBACK"); return fail(error); };

    let groupId: string;
    if ("newName" in target) {
      const name = target.newName.trim();
      if (!matchKey(name)) return await refuse("Give the group a name.");
      const owner = await nameOwner(c, name);
      if (owner) return await refuse(nameTaken(owner));
      groupId = (await createGroup(c, name)).id;
    } else {
      const g = await loadGroup(c, target.groupId);
      if (!g) return await refuse("Group not found.");
      groupId = g.id;
    }
    // The event's own name becomes an extra name, so later events by that name join too.
    const owner = await nameOwner(c, ev.name);
    if (owner && owner.id !== groupId) return await refuse(nameTaken(owner));
    if (!owner && matchKey(ev.name)) {
      await c.query("INSERT INTO event_group_names (group_id, name_key) VALUES ($1, $2)", [groupId, matchKey(ev.name)]);
    }
    await joinGroup(c, groupId, eventId, "hand", today);
    await c.query("COMMIT");
    return { ok: true, value: (await loadGroup(db, groupId))! };
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

/**
 * Out for good: the sync never puts it back. Nothing is moved or recreated.
 * If no other live event in the group has its name, the group stops answering
 * to that name, so new events by that name stop joining. With `today`, the
 * group's graphics then follow its next date.
 */
export async function takeOutOfGroup(db: Db, eventId: string, today?: string): Promise<Result<true>> {
  const owned = db instanceof Pool ? await db.connect() : null;
  const c = owned ?? (db as PoolClient);
  try {
    if (owned) await c.query("BEGIN");
    await c.query(SYNC_LOCK);
    const ev = (await c.query("SELECT id, name, group_id FROM events WHERE id = $1 FOR UPDATE", [eventId])).rows[0];
    if (!ev) { if (owned) await c.query("ROLLBACK"); return fail("Event not found."); }
    await c.query("UPDATE events SET group_id = NULL, group_source = NULL, group_excluded = true WHERE id = $1", [eventId]);
    if (ev.group_id) {
      const key = matchKey(ev.name);
      const others: string[] = (await c.query(
        "SELECT name FROM events WHERE group_id = $1 AND NOT archived", [ev.group_id])).rows.map((r) => r.name);
      if (key && !others.some((n) => matchKey(n) === key)) {
        await c.query("DELETE FROM event_group_names WHERE group_id = $1 AND name_key = $2", [ev.group_id, key]);
      }
      if (today) await refreshGroupDueDates(c, ev.group_id, today);
    }
    if (owned) await c.query("COMMIT");
    return { ok: true, value: true };
  } catch (e) {
    if (owned) await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    owned?.release();
  }
}

/** The group stops answering to this name; events already in it stay. A group may be left with no names. */
export async function removeGroupName(db: Pool, id: string, name: string): Promise<Result<GroupRow>> {
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    await c.query(SYNC_LOCK);
    if (!(await loadGroup(c, id))) { await c.query("ROLLBACK"); return fail("Group not found."); }
    const r = await c.query("DELETE FROM event_group_names WHERE group_id = $1 AND name_key = $2", [id, matchKey(name)]);
    if (!r.rowCount) { await c.query("ROLLBACK"); return fail("This group doesn't have that name."); }
    await c.query("COMMIT");
    return { ok: true, value: (await loadGroup(db, id))! };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

/**
 * On: each upcoming date gets an "update the date" task per group graphic type
 * it lacks. Off: untouched date tasks are removed; ones someone worked on stay.
 */
export async function setDateTweak(db: Pool, groupId: string, on: boolean, today: string): Promise<Result<true>> {
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    await c.query(SYNC_LOCK);
    await c.query("SELECT 1 FROM events WHERE group_id = $1 ORDER BY id FOR UPDATE", [groupId]);
    const g = await c.query("UPDATE event_groups SET date_tweak = $2 WHERE id = $1", [groupId, on]);
    if (!g.rowCount) { await c.query("ROLLBACK"); return fail("Group not found."); }
    await c.query(
      `SELECT 1 FROM media_assets WHERE group_id = $1 OR (date_tweak AND event_id IN (SELECT id FROM events WHERE group_id = $1))
        ORDER BY id FOR UPDATE`, [groupId]);
    if (on) {
      // One per type: the group's oldest graphic of each type.
      const types = (await c.query(
        `SELECT DISTINCT ON (graphic_type) graphic_type, rule_days_before FROM media_assets
          WHERE group_id = $1 AND graphic_type IS NOT NULL ORDER BY graphic_type, created_at, id`, [groupId])).rows;
      const events = (await c.query(
        `SELECT id, start_date FROM events WHERE group_id = $1 AND NOT archived AND start_date >= $2 ORDER BY start_date, id`,
        [groupId, today])).rows;
      for (const e of events) {
        for (const t of types) {
          const has = await c.query(
            "SELECT 1 FROM media_assets WHERE event_id = $1 AND date_tweak AND graphic_type = $2 LIMIT 1", [e.id, t.graphic_type]);
          if (has.rowCount) continue;
          // A hand-made group graphic has no days-before; its date task is due on the day.
          const days: number = t.rule_days_before ?? 0;
          const due: string = (await c.query("SELECT ($1::date - $2::int)::text AS d", [e.start_date, days])).rows[0].d;
          const r = await createEventMedia(c, e.id, {
            description: DATE_TWEAK_DESCRIPTION, type: "graphic", graphicType: t.graphic_type, gatherDate: due,
          });
          if (!r.ok) throw new Error(r.error);
          await c.query("UPDATE media_assets SET rule_days_before = $2, date_tweak = true WHERE id = $1", [r.value.media.id, days]);
        }
      }
    } else {
      await c.query(
        `DELETE FROM media_assets ma WHERE ma.date_tweak AND ma.event_id IN (SELECT id FROM events WHERE group_id = $1)
            AND ${UNTOUCHED("ma")}`, [groupId]);
    }
    await c.query("COMMIT");
    return { ok: true, value: true };
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

/**
 * The sync's grouping, inside its save transaction. A Breeze event whose name a
 * group answers to joins it; other same-name events seen on two or more dates
 * start a group named after the oldest of them. Never touches an event already
 * in a group (so a hand choice stands), one taken out, or a series event.
 */
export async function autoGroup(c: PoolClient, today: string): Promise<{ joined: number; created: number }> {
  const candidates: Array<{ id: string; name: string; start_date: string | null; created_at: Date }> = (await c.query(
    `SELECT e.id, e.name, e.start_date, e.created_at FROM events e
      WHERE NOT e.archived AND e.group_id IS NULL AND NOT e.group_excluded AND e.source = 'breeze'
        AND NOT EXISTS (SELECT 1 FROM breeze_links l WHERE l.event_id = e.id AND l.breeze_instance_id IS NULL)
      ORDER BY e.start_date NULLS LAST, e.created_at, e.id`)).rows;
  let joined = 0, created = 0;
  const buckets = new Map<string, typeof candidates>();
  for (const e of candidates) {
    const groupId = await groupForName(c, e.name);
    if (groupId) {
      await joinGroup(c, groupId, e.id, "name", today);
      joined++;
      continue;
    }
    const key = matchKey(e.name);
    if (!key) continue;
    buckets.set(key, [...(buckets.get(key) ?? []), e]);
  }
  for (const bucket of buckets.values()) {
    const dates = new Set(bucket.map((e) => e.start_date).filter((d) => d !== null));
    if (bucket.length < 2 || dates.size < 2) continue;
    const oldest = bucket.reduce((a, b) => (+b.created_at < +a.created_at ? b : a));
    const group = await createGroup(c, oldest.name);
    created++;
    for (const e of bucket) {
      await joinGroup(c, group.id, e.id, "name", today);
      joined++;
    }
  }
  return { joined, created };
}

export { refreshGroupDueDates };

/** What drafting knows about an event: the group's shared details, a blank line, then the event's own notes. */
export function eventContext(groupDetails: string | null | undefined, notes: string | null | undefined): string {
  return [groupDetails, notes].map((x) => (x || "").trim()).filter(Boolean).join("\n\n");
}
