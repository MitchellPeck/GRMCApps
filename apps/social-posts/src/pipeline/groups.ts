// Event groups: events that recur irregularly share one graphic per type and
// shared details. A group owns the names it answers to (normalised by matchKey).
import { Pool, PoolClient } from "pg";
import { matchKey } from "./breeze-dedupe";
import { EventRow, MediaRow, eventOf, mediaOf, MEDIA_SELECT, getMediaRow } from "./repo";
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

export async function createGroup(db: Db, name: string): Promise<GroupRow> {
  const r = await db.query("INSERT INTO event_groups (name) VALUES ($1) RETURNING id", [name]);
  const id: string = r.rows[0].id;
  await db.query("INSERT INTO event_group_names (group_id, name_key) VALUES ($1, $2) ON CONFLICT DO NOTHING", [id, matchKey(name)]);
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
  const r = await db.query(
    `SELECT g.id FROM event_group_names n JOIN event_groups g ON g.id = n.group_id
      WHERE n.name_key = $1 ORDER BY g.created_at, g.id LIMIT 1`, [matchKey(name)]);
  return r.rowCount ? r.rows[0].id : null;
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
