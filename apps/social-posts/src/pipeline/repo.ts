// Content pipeline storage: events, content items and media assets. Every
// screen (both calendars, the board, event pages, the dashboard) is a filtered
// read over these three tables — nothing here keeps a second copy of a date or
// a status.
import { Pool, PoolClient, types } from "pg";
import { EVENT_COLORS, GAP_THRESHOLDS, DEFAULT_PLATFORMS, UPCOMING_DAYS } from "./config";
import { addDays } from "../dates";
import {
  ContentInput, ContentStatus, EventInput, Gap, MediaInput, MediaStatus, Result,
  checkStatusChange, computeGaps, GapEvent, lateMediaWarning, resolveMediaStatus,
  CONTENT_STATUSES,
  datelessStatusError,
} from "./rules";
import { propagate } from "./recurring";
import { describeRule } from "./recurrence";
import { captionWarnings, imageRuleError } from "./platforms";
import { Override, Profile, SourceRef } from "./drafting";
import { linksFor } from "./metricool-links";

// Hand `date` columns back as "YYYY-MM-DD" strings. pg's default turns them
// into a JS Date at local midnight — exactly the one-day drift these calendar
// dates exist to avoid. Set here rather than in db.ts so tests, which build
// their own Pool, get it too.
types.setTypeParser(types.builtins.DATE, (v) => v);

type Db = Pool | PoolClient;
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

// ── Row shapes ───────────────────────────────────────────────────────────────

export interface EventRow {
  id: string; name: string; kind: string; color: string;
  startDate: string | null; endDate: string | null; seriesId: string | null;
  ownerEmail: string; notes: string; archived: boolean;
  /** Grace Notes: the picture for the email, and the flag asking the admin to look. */
  imageUrl: string; reviewNote: string;
  drafting: Profile;
  /** "breeze" when the Breeze sync made it; its flag when Breeze no longer lists it. */
  source: "manual" | "breeze"; breezeMissingSince: string | null; breezeCalendarId: string | null;
  /** Every calendar a Breeze copy of this event came from (empty for a manual event). */
  breezeCalendarIds: string[];
  /** The user chose Keep, so the sync no longer flags it as removed. */
  breezeKept: boolean;
  /** The event group this event shares a graphic and details with. */
  groupId: string | null; groupName: string; groupDetails: string;
  /** A repeating Breeze event's current date (the series row's own dates are its span). */
  anchorDate: string | null;
  itemCount?: number;
  /** Grace Notes: the event is in the issue being collected (listEvents only). */
  inGraceNotes?: boolean;
}

export interface ContentRow {
  id: string; title: string; eventId: string | null; eventName: string; eventColor: string; eventKind: string;
  platforms: string[]; publishDate: string | null; publishTime: string | null; status: ContentStatus;
  ownerEmail: string; brief: string; caption: string; noMediaNeeded: boolean;
  captionMode: "same" | "separate"; captions: Record<string, string>;
  drafting: Override; sourceRef: SourceRef | null; phase: string;
  seriesId: string | null; postIdx: number | null; draftId: number | null; draftKey: string;
  mediaTotal: number; mediaDone: number;
  /** Files added straight to the post (not things to collect). */
  attachmentCount: number;
  /** Why a Scheduled post hasn't become Published, if the last check found a reason. */
  publishCheck: string;
  recurrenceId: string | null; occurrenceDate: string | null; detached: boolean;
  /** Where this post stands in Metricool, per platform (gone ones included; the page decides). */
  links: Array<{ network: string; state: string; scheduledFor: string; publicUrl: string; detail: string }>;
  /** The post this one was split off from when its platforms went at different times. */
  splitFrom: { id: string; title: string; at: string } | null;
  fromMetricool: boolean;
}

export interface MediaRow {
  /** Null for a graphic that belongs to the event itself rather than a post. */
  id: string; contentItemId: string | null; description: string; type: string;
  gatherDate: string | null; gatherLocation: string; assigneeEmail: string; status: MediaStatus;
  fileLink: string; notes: string; approvalId: number | null; approvalTitle: string;
  fileName: string; fileType: string; kind: "collect" | "attachment"; position: number;
  /** The post's title, date and status; "" / null / null for event-level media. */
  itemTitle: string; itemPublishDate: string | null; itemStatus: ContentStatus | null;
  eventId: string | null; eventName: string; eventColor: string;
  graphicType: string | null;
  /** The offset a checklist rule made it with, and whether its date was moved by hand since. */
  ruleDaysBefore: number | null; dueEdited: boolean;
  /** Belongs to the event directly (no post, no group). */
  onEvent: boolean;
  /** Set when the graphic belongs to an event group, shared by all its events. */
  groupId: string | null; groupName: string; dateTweak: boolean;
}

export function eventOf(r: any): EventRow {
  const e: EventRow = {
    id: r.id, name: r.name, kind: r.kind, color: r.color,
    startDate: r.start_date, endDate: r.end_date, seriesId: r.series_id,
    ownerEmail: r.owner_email, notes: r.notes, archived: r.archived,
    imageUrl: r.image_url ?? "", reviewNote: r.review_note ?? "",
    drafting: r.drafting || {},
    source: r.source === "breeze" ? "breeze" : "manual",
    breezeMissingSince: r.breeze_missing_since ? new Date(r.breeze_missing_since).toISOString() : null,
    breezeCalendarId: r.breeze_calendar_id ?? null, breezeCalendarIds: r.breeze_calendar_ids ?? [], breezeKept: !!r.breeze_kept, groupId: r.group_id ?? null, groupName: r.group_name ?? "", groupDetails: r.group_details ?? "", anchorDate: r.anchor_date ?? null,
  };
  if (r.item_count != null) e.itemCount = Number(r.item_count);
  if (r.in_grace_notes != null) e.inGraceNotes = !!r.in_grace_notes;
  return e;
}

// "09:30:00" → "09:30", the shape <input type="time"> wants.
const hhmm = (t: string | null) => (t ? t.slice(0, 5) : null);

function contentOf(r: any): ContentRow {
  return {
    id: r.id, title: r.title, eventId: r.event_id,
    eventName: r.event_name || "", eventColor: r.event_color || "", eventKind: r.event_kind || "",
    platforms: r.platforms || [], publishDate: r.publish_date, publishTime: hhmm(r.publish_time),
    status: r.status, ownerEmail: r.owner_email, brief: r.brief, caption: r.caption,
    noMediaNeeded: r.no_media_needed, captionMode: r.caption_mode || "same", captions: r.captions || {},
    drafting: r.drafting || {}, sourceRef: r.source_ref ?? null, phase: r.phase || "", seriesId: r.series_id,
    postIdx: r.post_idx == null ? null : Number(r.post_idx),
    draftId: r.draft_id == null ? null : Number(r.draft_id), draftKey: r.draft_key,
    mediaTotal: Number(r.media_total || 0), mediaDone: Number(r.media_done || 0), attachmentCount: Number(r.attachment_count || 0), publishCheck: r.publish_check || "",
    recurrenceId: r.recurrence_id ?? null, occurrenceDate: r.occurrence_date ?? null, detached: !!r.detached,
    links: [],
    splitFrom: r.split_from ? { id: r.split_from, title: r.split_from_title || "", at: r.split_at ? new Date(r.split_at).toISOString() : "" } : null,
    fromMetricool: !!r.from_metricool,
  };
}

/** One query for every row's links, not one per row. */
async function withLinks(db: Db, rows: ContentRow[]): Promise<ContentRow[]> {
  const byId = await linksFor(db as Pool, rows.map((r) => r.id));
  for (const r of rows) {
    r.links = (byId.get(r.id) || []).map((l) => ({
      network: l.network, state: l.state, scheduledFor: l.scheduledFor, publicUrl: l.publicUrl, detail: l.detail }));
  }
  return rows;
}

export function mediaOf(r: any): MediaRow {
  return {
    id: r.id, contentItemId: r.content_item_id, description: r.description, type: r.type,
    gatherDate: r.gather_date, gatherLocation: r.gather_location, assigneeEmail: r.assignee_email,
    status: r.status, fileLink: r.file_link, notes: r.notes,
    approvalId: r.approval_id ?? null, approvalTitle: r.approval_title || "",
    fileName: r.file_name || "", fileType: r.file_type || "", kind: r.kind || "collect", position: Number(r.position || 0),
    itemTitle: r.item_title || "", itemPublishDate: r.item_publish_date ?? null, itemStatus: r.item_status ?? null,
    eventId: r.owner_event_id ?? null, eventName: r.event_name || "", eventColor: r.event_color || "",
    graphicType: r.graphic_type ?? null,
    ruleDaysBefore: r.rule_days_before == null ? null : Number(r.rule_days_before), dueEdited: !!r.due_edited,
    onEvent: r.event_id != null,
    groupId: r.group_id ?? null, groupName: r.group_name || "", dateTweak: !!r.date_tweak,
  };
}

const CONTENT_SELECT = `
  SELECT ci.*, e.name AS event_name, e.color AS event_color, e.kind AS event_kind,
         COALESCE(m.total, 0) AS media_total, COALESCE(m.done, 0) AS media_done, COALESCE(m.attached, 0) AS attachment_count,
         o.title AS split_from_title
    FROM content_items ci
    LEFT JOIN content_items o ON o.id = ci.split_from
    LEFT JOIN events e ON e.id = ci.event_id
    LEFT JOIN (
      SELECT content_item_id,
             count(*) FILTER (WHERE kind = 'collect') AS total,
             count(*) FILTER (WHERE kind = 'collect' AND status IN ('captured','edited')) AS done,
             count(*) FILTER (WHERE kind = 'attachment') AS attached
        FROM media_assets GROUP BY content_item_id
    ) m ON m.content_item_id = ci.id`;

// A media row belongs to a post or (graphics) straight to an event, so both
// joins are LEFT; its event is its own or its post's.
export const MEDIA_SELECT = `
  SELECT ma.*, ci.title AS item_title, ci.publish_date AS item_publish_date, ci.status AS item_status,
         COALESCE(ma.event_id, ci.event_id) AS owner_event_id, e.name AS event_name, e.color AS event_color,
         g.name AS group_name
    FROM media_assets ma
    LEFT JOIN content_items ci ON ci.id = ma.content_item_id
    LEFT JOIN event_groups g ON g.id = ma.group_id
    LEFT JOIN events e ON e.id = COALESCE(ma.event_id, ci.event_id)`;

// Builds "SET a = $1, b = $2" from a camelCase patch, skipping unknown keys.
function setClause(patch: Record<string, unknown>, columns: Record<string, string>, vals: unknown[]): string[] {
  const sets: string[] = [];
  for (const key of Object.keys(patch)) {
    const col = columns[key];
    if (!col) continue;
    vals.push(patch[key]);
    sets.push(`${col} = $${vals.length}`);
  }
  return sets;
}

// ── Events ───────────────────────────────────────────────────────────────────

const EVENT_COLUMNS: Record<string, string> = {
  name: "name", kind: "kind", color: "color", startDate: "start_date", endDate: "end_date",
  ownerEmail: "owner_email", notes: "notes", archived: "archived", drafting: "drafting",
  breezeMissingSince: "breeze_missing_since", breezeKept: "breeze_kept",
};

export async function nextEventColor(db: Db): Promise<string> {
  const r = await db.query("SELECT count(*) AS n FROM events");
  return EVENT_COLORS[Number(r.rows[0].n) % EVENT_COLORS.length];
}

export async function listEvents(db: Db, opts: { archived?: boolean } = {}): Promise<EventRow[]> {
  const where = opts.archived === undefined ? "" : "WHERE e.archived = $1";
  const r = await db.query(
    `SELECT e.*, (SELECT COALESCE(array_agg(DISTINCT l.calendar_id ORDER BY l.calendar_id), '{}') FROM breeze_links l WHERE l.event_id = e.id) AS breeze_calendar_ids, (SELECT g.name FROM event_groups g WHERE g.id = e.group_id) AS group_name, (SELECT g.details FROM event_groups g WHERE g.id = e.group_id) AS group_details,
            (SELECT count(*) FROM content_items ci WHERE ci.event_id = e.id AND ci.status <> 'cancelled') AS item_count,
            EXISTS (SELECT 1 FROM gn_pieces p JOIN gn_issues i ON i.id = p.issue_id
                     WHERE p.event_id = e.id AND p.status <> 'dropped' AND i.status = 'collecting') AS in_grace_notes
       FROM events e ${where}
      ORDER BY e.archived, CASE e.kind WHEN 'event' THEN 0 WHEN 'series' THEN 1 ELSE 2 END,
               e.start_date NULLS LAST, lower(e.name)`,
    opts.archived === undefined ? [] : [opts.archived],
  );
  return r.rows.map(eventOf);
}

export async function createEvent(db: Db, input: EventInput): Promise<EventRow> {
  const color = input.color || (await nextEventColor(db));
  const r = await db.query(
    `INSERT INTO events (name, kind, color, start_date, end_date, owner_email, notes, archived)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [input.name, input.kind || "event", color, input.startDate ?? null, input.endDate ?? null,
     input.ownerEmail || "", input.notes || "", input.archived ?? false],
  );
  return eventOf(r.rows[0]);
}

export async function updateEvent(db: Db, id: string, input: EventInput): Promise<Result<EventRow>> {
  const vals: unknown[] = [];
  const sets = setClause(input as Record<string, unknown>, EVENT_COLUMNS, vals);
  if (sets.length) {
    vals.push(id);
    const r = await db.query(`UPDATE events SET ${sets.join(", ")} WHERE id = $${vals.length} RETURNING *`, vals);
    if (!r.rowCount) return fail("Event not found.");
    const e = eventOf(r.rows[0]);
    // A date range is only checkable once both ends are known.
    if (e.startDate && e.endDate && e.endDate < e.startDate) {
      return fail("The end date is before the start date.");
    }
    return { ok: true, value: e };
  }
  const r = await db.query(`SELECT e.*, (SELECT COALESCE(array_agg(DISTINCT l.calendar_id ORDER BY l.calendar_id), '{}') FROM breeze_links l WHERE l.event_id = e.id) AS breeze_calendar_ids, (SELECT g.name FROM event_groups g WHERE g.id = e.group_id) AS group_name, (SELECT g.details FROM event_groups g WHERE g.id = e.group_id) AS group_details FROM events e WHERE e.id = $1`, [id]);
  return r.rowCount ? { ok: true, value: eventOf(r.rows[0]) } : fail("Event not found.");
}

/** The admin has looked at a Grace Notes marker ("New from…", "Changed by…"); clear it. */
export async function clearEventReview(db: Db, id: string): Promise<Result<true>> {
  const r = await db.query("UPDATE events SET review_note = '' WHERE id = $1", [id]);
  return r.rowCount ? { ok: true, value: true } : fail("Event not found.");
}

/**
 * Edit an event and set its picture as one unit: if either fails, neither is saved.
 * With `today`, a grouped event's group graphics then follow its (possibly new) next date.
 */
export async function updateEventAndImage(pool: Pool, id: string, input: EventInput, image?: string, today?: string): Promise<Result<EventRow>> {
  const client = await pool.connect();
  let r: Result<EventRow>;
  try {
    await client.query("BEGIN");
    if (image !== undefined) {
      const set = await setEventImage(client, id, image);
      if (!set.ok) { await client.query("ROLLBACK"); return set; }
    }
    r = await updateEvent(client, id, input);
    if (!r.ok) { await client.query("ROLLBACK"); return r; }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
  // After the commit, on its own: no event lock is held while the group's graphics are updated.
  if (today && r.value.groupId) await refreshGroupDueDates(pool, r.value.groupId, today);
  return r;
}

export async function setEventImage(db: Db, id: string, url: string): Promise<Result<true>> {
  const r = await db.query("UPDATE events SET image_url = $2 WHERE id = $1", [id, url]);
  return r.rowCount ? { ok: true, value: true } : fail("Event not found.");
}

// Deleting an event never deletes its posts: the FK clears their event_id.
// With `today`, its group's graphics then follow the group's next date.
export async function deleteEvent(db: Db, id: string, today?: string): Promise<Result<true>> {
  const r = await db.query("DELETE FROM events WHERE id = $1 RETURNING group_id", [id]);
  if (!r.rowCount) return fail("Event not found.");
  if (today && r.rows[0].group_id) await refreshGroupDueDates(db, r.rows[0].group_id, today);
  return { ok: true, value: true };
}

/**
 * Open group graphics made by a rule are due their days-before ahead of the
 * group's next upcoming date; with no upcoming date they keep their date.
 * Direct SQL: these are not hand edits. Returns how many moved.
 */
export async function refreshGroupDueDates(c: Db, groupId: string | null, today: string): Promise<number> {
  const r = await c.query(
    `UPDATE media_assets ma
        SET gather_date = nx.next_date - ma.rule_days_before,
            status = CASE WHEN ma.status = 'needed' THEN 'scheduled' ELSE ma.status END
       FROM (SELECT group_id, min(start_date) AS next_date FROM events
              WHERE group_id IS NOT NULL AND NOT archived AND start_date >= $2::date
                AND ($1::text IS NULL OR group_id = $1) GROUP BY group_id) nx
      WHERE ma.group_id = nx.group_id AND ma.status IN ('needed','scheduled') AND NOT ma.due_edited
        AND ma.rule_days_before IS NOT NULL
        AND ma.gather_date IS DISTINCT FROM (nx.next_date - ma.rule_days_before)`,
    [groupId, today]);
  return r.rowCount ?? 0;
}

export async function getEvent(db: Db, id: string): Promise<Result<{ event: EventRow; items: ContentRow[]; media: MediaRow[] }>> {
  const e = await db.query(`SELECT e.*, (SELECT COALESCE(array_agg(DISTINCT l.calendar_id ORDER BY l.calendar_id), '{}') FROM breeze_links l WHERE l.event_id = e.id) AS breeze_calendar_ids, (SELECT g.name FROM event_groups g WHERE g.id = e.group_id) AS group_name, (SELECT g.details FROM event_groups g WHERE g.id = e.group_id) AS group_details FROM events e WHERE e.id = $1`, [id]);
  if (!e.rowCount) return fail("Event not found.");
  const items = await listContent(db, { eventId: id, includeCancelled: true });
  const media = await listMedia(db, { eventId: id });
  return { ok: true, value: { event: eventOf(e.rows[0]), items, media } };
}

// ── Content items ────────────────────────────────────────────────────────────

export interface ContentFilters {
  from?: string; to?: string; eventId?: string; platform?: string; statuses?: string[];
  ownerEmail?: string; ids?: string[]; undated?: boolean; includeCancelled?: boolean;
}

export async function listContent(db: Db, f: ContentFilters): Promise<ContentRow[]> {
  const where: string[] = [];
  const vals: unknown[] = [];
  const add = (sql: string, v: unknown) => { vals.push(v); where.push(sql.replace("?", `$${vals.length}`)); };
  if (f.from) add("ci.publish_date >= ?", f.from);
  if (f.to) add("ci.publish_date <= ?", f.to);
  if (f.undated) where.push("ci.publish_date IS NULL");
  if (f.eventId) add("ci.event_id = ?", f.eventId);
  if (f.platform) add("? = ANY(ci.platforms)", f.platform);
  if (f.ownerEmail) add("lower(ci.owner_email) = lower(?)", f.ownerEmail);
  if (f.ids) add("ci.id = ANY(?)", f.ids);
  if (f.statuses && f.statuses.length) add("ci.status = ANY(?)", f.statuses);
  // Cancelled posts stay in history but off the calendars unless asked for.
  else if (!f.includeCancelled) where.push("ci.status <> 'cancelled'");
  const r = await db.query(
    `${CONTENT_SELECT} ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY ci.publish_date NULLS LAST, ci.publish_time NULLS LAST, ci.created_at`,
    vals,
  );
  return withLinks(db, r.rows.map(contentOf));
}

export async function getContentRow(db: Db, id: string): Promise<ContentRow | null> {
  const r = await db.query(`${CONTENT_SELECT} WHERE ci.id = $1`, [id]);
  return r.rowCount ? (await withLinks(db, [contentOf(r.rows[0])]))[0] : null;
}

export interface ContentDetail {
  item: ContentRow; media: MediaRow[];
  /**
   * The graphics of the group this post's event is in, shown after its own media. Where this date's
   * "update the date" task of a type has a file, that task stands in for the group's graphic of the type.
   */
  groupMedia: MediaRow[];
  /** The group this post's event is in. */
  group: { id: string; name: string } | null;
  /** Where the caption came from, when the automated drafting wrote it. */
  source: { kind: "series"; seriesName: string; postNumber: number } | { kind: "run"; run: string; key: string; draftedAt: string } | null;
  /** The recurring post this is one occurrence of. */
  recurrence: { id: string; title: string; summary: string } | null;
}

export async function getContent(db: Db, id: string): Promise<Result<ContentDetail>> {
  const item = await getContentRow(db, id);
  if (!item) return fail("Post not found.");
  const media = await listMedia(db, { contentItemId: id });
  const g = item.eventId
    ? (await db.query(
        "SELECT g.id, g.name FROM events x JOIN event_groups g ON g.id = x.group_id WHERE x.id = $1", [item.eventId])).rows[0]
    : undefined;
  const group: ContentDetail["group"] = g ? { id: g.id, name: g.name } : null;
  let groupMedia: MediaRow[] = [];
  if (group) {
    const shared = (await db.query(`${MEDIA_SELECT} WHERE ma.group_id = $1 ORDER BY ma.created_at, ma.id`, [group.id])).rows.map(mediaOf);
    // This date's own version of a graphic, once it has a file.
    const dated = (await db.query(
      `${MEDIA_SELECT} WHERE ma.event_id = $1 AND ma.date_tweak AND ma.graphic_type IS NOT NULL
          AND (ma.approval_id IS NOT NULL OR (ma.file_link <> '' AND ma.file_type <> ''))
        ORDER BY ma.created_at, ma.id`, [item.eventId])).rows.map(mediaOf);
    groupMedia = shared.map((m) => (m.graphicType && dated.find((d) => d.graphicType === m.graphicType)) || m);
  }
  let source: ContentDetail["source"] = null;
  if (item.seriesId != null && item.postIdx != null) {
    const s = await db.query("SELECT name FROM series WHERE id = $1", [item.seriesId]);
    if (s.rowCount) source = { kind: "series", seriesName: s.rows[0].name, postNumber: item.postIdx + 1 };
  } else if (item.draftId != null) {
    const d = await db.query("SELECT run, key, created_at FROM post_drafts WHERE id = $1", [item.draftId]);
    if (d.rowCount) source = { kind: "run", run: d.rows[0].run, key: d.rows[0].key, draftedAt: String(d.rows[0].created_at) };
  }
  let recurrence: ContentDetail["recurrence"] = null;
  if (item.recurrenceId) {
    const r = await db.query("SELECT * FROM recurrences WHERE id = $1", [item.recurrenceId]);
    if (r.rowCount) {
      const x = r.rows[0];
      recurrence = { id: x.id, title: x.title, summary: describeRule({
        freq: x.freq, interval: x.every, weekdays: x.weekdays || [], monthDay: x.month_day, nth: x.nth,
        weekday: x.weekday, startDate: x.start_date, endDate: x.end_date, count: x.max_count,
      }) };
    }
  }
  return { ok: true, value: { item, media, groupMedia, group, source, recurrence } };
}

const CONTENT_COLUMNS: Record<string, string> = {
  title: "title", eventId: "event_id", platforms: "platforms", publishDate: "publish_date",
  publishTime: "publish_time", status: "status", ownerEmail: "owner_email", brief: "brief",
  caption: "caption", noMediaNeeded: "no_media_needed", captionMode: "caption_mode", captions: "captions",
  drafting: "drafting", sourceRef: "source_ref", phase: "phase",
};

async function eventExists(db: Db, id: string | null | undefined): Promise<boolean> {
  if (!id) return true;
  const r = await db.query("SELECT 1 FROM events WHERE id = $1", [id]);
  return !!r.rowCount;
}

/**
 * Idea → Planned once there's a brief; Idea or Planned → Drafted once there's
 * a caption (on any platform). Only ever forward, and only from those two.
 */
export function autoStatus(s: ContentStatus, item: { brief?: string; caption?: string; captions?: Record<string, string> }): ContentStatus {
  const hasCaption = !!(item.caption && item.caption.trim()) || Object.values(item.captions || {}).some((v) => v && v.trim());
  if ((s === "idea" || s === "planned") && hasCaption) return "drafted";
  if (s === "idea" && item.brief && item.brief.trim()) return "planned";
  return s;
}

export async function createContent(db: Db, input: ContentInput, createdBy: string): Promise<Result<ContentRow>> {
  const dateErr = datelessStatusError(input.status, input.publishDate);
  if (dateErr) return fail(dateErr);
  if (!(await eventExists(db, input.eventId))) return fail("That event no longer exists.");
  const imageErr = imageRuleError(input.platforms ?? DEFAULT_PLATFORMS, !!input.noMediaNeeded);
  if (imageErr) return fail(imageErr);
  const status = autoStatus(input.status || "idea", input);
  // A brand-new post has no media, so the Ready gate applies to its first status too.
  const gate = checkStatusChange(status, { noMediaNeeded: !!input.noMediaNeeded }, []);
  if (!gate.ok) return gate;
  const r = await db.query(
    `INSERT INTO content_items (title, event_id, platforms, publish_date, publish_time, status, owner_email,
                                brief, caption, no_media_needed, caption_mode, captions, drafting, source_ref, phase, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
    // A time with no day means nothing, so an undated post keeps no time.
    [input.title, input.eventId ?? null, input.platforms ?? DEFAULT_PLATFORMS, input.publishDate ?? null,
     input.publishDate ? input.publishTime ?? null : null, status, input.ownerEmail || "", input.brief || "", input.caption || "",
     !!input.noMediaNeeded, input.captionMode || "same", input.captions || {}, input.drafting || {},
     input.sourceRef ?? null, input.phase || "", createdBy],
  );
  return { ok: true, value: (await getContentRow(db, r.rows[0].id))! };
}

/** JSON with object keys sorted, for comparing values regardless of key order. */
function canonical(v: unknown): string {
  return JSON.stringify(v ?? null, (_k, x) => x && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, (x as Record<string, unknown>)[k]])) : x);
}

// Fields a recurring post's template sets. Changing one on a single
// occurrence detaches it, so later series-wide edits leave it alone.
const TEMPLATE_KEYS: Array<keyof ContentInput> = ["title", "brief", "eventId", "platforms", "ownerEmail", "publishTime", "noMediaNeeded", "publishDate", "drafting", "captionMode"];

/**
 * scope "future" (recurring posts only): the template fields in this change
 * also become the recurrence's, and reach every later occurrence nobody has
 * worked on yet.
 */
export async function updateContent(
  db: Db, id: string, input: ContentInput, scope: "this" | "future" = "this",
): Promise<Result<{ item: ContentRow; warnings: string[] }>> {
  const current = await getContentRow(db, id);
  if (!current) return fail("Post not found.");
  if ("eventId" in input && !(await eventExists(db, input.eventId))) return fail("That event no longer exists.");
  const imageErr = imageRuleError(input.platforms ?? current.platforms, input.noMediaNeeded ?? current.noMediaNeeded);
  if (imageErr) return fail(imageErr);

  // The status and date this change would leave behind.
  // Only judged when the change touches one of them, so an old undated
  // Scheduled post can still have its title fixed.
  const dateErr = "status" in input || "publishDate" in input
    ? datelessStatusError(input.status ?? current.status, "publishDate" in input ? input.publishDate : current.publishDate)
    : null;
  if (dateErr) return fail(dateErr);
  // A time with no day means nothing, so clearing the date clears the time too.
  // That is this post's alone: it never becomes the series' time below.
  const dateCleared = "publishDate" in input && !input.publishDate;
  if (dateCleared) { input.publishDate = null; input.publishTime = null; }

  const media = await listMedia(db, { contentItemId: id });
  if (input.status && input.status !== current.status) {
    const noMediaNeeded = input.noMediaNeeded ?? current.noMediaNeeded;
    const gate = checkStatusChange(input.status, { noMediaNeeded }, media);
    if (!gate.ok) return gate;
  }

  // Drop template fields that arrive unchanged (jsonb hands keys back in its
  // own order), so re-saving a post can't detach it from its series.
  for (const k of TEMPLATE_KEYS) {
    if (k in input && canonical((input as Record<string, unknown>)[k]) === canonical((current as unknown as Record<string, unknown>)[k])) {
      delete (input as Record<string, unknown>)[k];
    }
  }
  const vals: unknown[] = [];
  const sets = setClause(input as Record<string, unknown>, CONTENT_COLUMNS, vals);
  if (sets.length) {
    vals.push(id);
    // A date moved by hand stays put when the event's date moves later. An
    // unchanged publishDate was dropped above, so only a real move counts.
    const dueEdited = "publishDate" in input ? ", due_edited = true" : "";
    await db.query(`UPDATE content_items SET ${sets.join(", ")}${dueEdited}, updated_at = now() WHERE id = $${vals.length}`, vals);
  }
  const touchesTemplate = TEMPLATE_KEYS.some((k) => k in input);
  if (current.recurrenceId && touchesTemplate) {
    if (scope === "future") {
      const tpl: Record<string, unknown> = {};
      for (const k of TEMPLATE_KEYS) {
        if (k === "publishDate" || (k === "publishTime" && dateCleared) || !(k in input)) continue;
        tpl[k] = (input as Record<string, unknown>)[k];
      }
      const map: Record<string, string> = {
        title: "title", brief: "brief", eventId: "event_id", platforms: "platforms", ownerEmail: "owner_email",
        publishTime: "publish_time", noMediaNeeded: "no_media_needed", drafting: "drafting", captionMode: "caption_mode",
      };
      const keys = Object.keys(tpl);
      if (keys.length) {
        await db.query(
          `UPDATE recurrences SET ${keys.map((k, i) => `${map[k]} = $${i + 1}`).join(", ")}, updated_at = now() WHERE id = $${keys.length + 1}`,
          [...keys.map((k) => tpl[k]), current.recurrenceId],
        );
        await propagate(db, current.recurrenceId, current.occurrenceDate || current.publishDate || "", tpl, id);
      }
    } else {
      await db.query("UPDATE content_items SET detached = true WHERE id = $1", [id]);
    }
  }
  let item = (await getContentRow(db, id))!;
  if ("status" in input) {
    // A status chosen by a person replaces whatever the last publish check said.
    await db.query("UPDATE content_items SET publish_check = '' WHERE id = $1 AND publish_check <> ''", [id]);
  } else {
    const next = autoStatus(item.status, item);
    if (next !== item.status) {
      await db.query("UPDATE content_items SET status = $2, updated_at = now() WHERE id = $1", [id, next]);
      item = (await getContentRow(db, id))!;
    }
  }

  const warnings = media
    .filter((m) => lateMediaWarning(m.gatherDate, item.publishDate))
    .map((m) => `${m.description}: ${lateMediaWarning(m.gatherDate, item.publishDate)}`)
    .concat(captionWarnings(item));
  return { ok: true, value: { item, warnings } };
}

export async function deleteContent(db: Db, id: string): Promise<Result<{ mediaDeleted: number; skipped?: boolean }>> {
  // Deleting one occurrence of a recurring post would only have the generator
  // put it back, so it is skipped (cancelled) instead.
  const rec = await db.query("SELECT recurrence_id FROM content_items WHERE id = $1", [id]);
  if (rec.rowCount && rec.rows[0].recurrence_id) {
    await db.query("UPDATE content_items SET status = 'cancelled', detached = true, updated_at = now() WHERE id = $1", [id]);
    return { ok: true, value: { mediaDeleted: 0, skipped: true } };
  }
  const m = await db.query("SELECT count(*) AS n FROM media_assets WHERE content_item_id = $1", [id]);
  const r = await db.query("DELETE FROM content_items WHERE id = $1", [id]);
  if (!r.rowCount) return fail("Post not found.");
  return { ok: true, value: { mediaDeleted: Number(m.rows[0].n) } };
}

// ── Media assets ─────────────────────────────────────────────────────────────

export interface MediaFilters {
  from?: string; to?: string; eventId?: string; assigneeEmail?: string; statuses?: string[];
  unscheduled?: boolean; contentItemId?: string; ids?: string[]; includeCancelled?: boolean;
  /** One group's graphics. */
  groupId?: string;
}

/** One post's media in its Media-field order; elsewhere media means things to collect. */

export async function listMedia(db: Db, f: MediaFilters): Promise<MediaRow[]> {
  const where: string[] = [];
  const vals: unknown[] = [];
  const add = (sql: string, v: unknown) => { vals.push(v); where.push(sql.replace("?", `$${vals.length}`)); };
  if (f.from) add("ma.gather_date >= ?", f.from);
  if (f.to) add("ma.gather_date <= ?", f.to);
  if (f.unscheduled) where.push("ma.gather_date IS NULL");
  // An event's own graphics and posts' media, and the graphics of the group it is in.
  if (f.eventId) {
    vals.push(f.eventId);
    where.push(`(COALESCE(ma.event_id, ci.event_id) = $${vals.length}
      OR ma.group_id = (SELECT x.group_id FROM events x WHERE x.id = $${vals.length}))`);
  }
  if (f.groupId) add("ma.group_id = ?", f.groupId);
  if (f.assigneeEmail) add("lower(ma.assignee_email) = lower(?)", f.assigneeEmail);
  if (f.statuses && f.statuses.length) add("ma.status = ANY(?)", f.statuses);
  if (f.contentItemId) add("ma.content_item_id = ?", f.contentItemId);
  if (f.ids) add("ma.id = ANY(?)", f.ids);
  // Event-level graphics have no post to be cancelled; an archived event's drop out instead.
  if (!f.includeCancelled && !f.contentItemId && !f.eventId) {
    where.push("(ci.id IS NULL OR ci.status <> 'cancelled')", "(ma.event_id IS NULL OR NOT e.archived)");
  }
  // A group's graphics leave with the group's last live event, as an event's do with its event.
  if (!f.includeCancelled && !f.contentItemId && !f.eventId && !f.groupId) {
    where.push("(ma.group_id IS NULL OR EXISTS (SELECT 1 FROM events ge WHERE ge.group_id = ma.group_id AND NOT ge.archived))");
  }
  // Attachments aren't things to gather: capture calendars, My work, event
  // tables and gap alerts never see them. A post's own media includes them.
  if (!f.contentItemId) where.push("ma.kind = 'collect'");
  const order = f.contentItemId ? "ma.position, ma.created_at" : "ma.gather_date NULLS LAST, ci.publish_date NULLS LAST, ma.created_at";
  const r = await db.query(
    `${MEDIA_SELECT} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${order}`,
    vals,
  );
  return r.rows.map(mediaOf);
}

export async function getMediaRow(db: Db, id: string): Promise<MediaRow | null> {
  const r = await db.query(`${MEDIA_SELECT} WHERE ma.id = $1`, [id]);
  return r.rowCount ? mediaOf(r.rows[0]) : null;
}

const MEDIA_COLUMNS: Record<string, string> = {
  description: "description", type: "type", gatherDate: "gather_date", gatherLocation: "gather_location",
  assigneeEmail: "assignee_email", status: "status", fileLink: "file_link", notes: "notes",
  approvalId: "approval_id", approvalTitle: "approval_title", fileName: "file_name", fileType: "file_type",
  position: "position", graphicType: "graphic_type",
};

export async function createMedia(
  db: Db, contentItemId: string, input: MediaInput,
): Promise<Result<{ media: MediaRow; warnings: string[] }>> {
  const item = await getContentRow(db, contentItemId);
  if (!item) return fail("Post not found.");
  const attachment = input.kind === "attachment";
  if (attachment) {
    // An attachment is its file, named after it unless given a name.
    if (!input.approvalId && !input.fileLink) return fail("Attach a file: choose one from Approvals or upload it.");
    input = { ...input, description: input.description || input.approvalTitle || input.fileName || "Attached file" };
  }
  const status = attachment ? { ok: true as const, value: "edited" as MediaStatus }
    : resolveMediaStatus({ status: "needed", gatherDate: null, fileLink: "", approvalId: null }, input);
  if (!status.ok) return status;
  const pos = (await db.query("SELECT COALESCE(max(position), -1) + 1 AS p FROM media_assets WHERE content_item_id = $1", [contentItemId])).rows[0].p;
  const r = await db.query(
    `INSERT INTO media_assets (content_item_id, description, type, gather_date, gather_location,
                               assignee_email, status, file_link, notes, approval_id, approval_title, file_name, file_type, kind, position,
                               graphic_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
    [contentItemId, input.description, input.type || "photo", input.gatherDate ?? null,
     input.gatherLocation || "", input.assigneeEmail || "", status.value, input.fileLink || "", input.notes || "",
     input.approvalId ?? null, input.approvalTitle || "", input.fileName || "", input.fileType || "",
     attachment ? "attachment" : "collect", pos, input.graphicType ?? null],
  );
  const media = (await getMediaRow(db, r.rows[0].id))!;
  const w = lateMediaWarning(media.gatherDate, media.itemPublishDate);
  return { ok: true, value: { media, warnings: w ? [w] : [] } };
}

/**
 * A graphic that belongs to the event itself (a Facebook cover, a slide), not
 * to any post. Always a thing to collect; there is no post date to warn against.
 */
export async function createEventMedia(
  db: Db, eventId: string, input: MediaInput,
): Promise<Result<{ media: MediaRow; warnings: string[] }>> {
  if (!eventId || !(await eventExists(db, eventId))) return fail("Event not found.");
  const status = resolveMediaStatus({ status: "needed", gatherDate: null, fileLink: "", approvalId: null }, input);
  if (!status.ok) return status;
  const r = await db.query(
    `INSERT INTO media_assets (event_id, description, type, gather_date, gather_location, assignee_email, status,
                               file_link, notes, approval_id, approval_title, file_name, file_type, kind, position, graphic_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'collect',0,$14) RETURNING id`,
    [eventId, input.description, input.type || "graphic", input.gatherDate ?? null,
     input.gatherLocation || "", input.assigneeEmail || "", status.value, input.fileLink || "", input.notes || "",
     input.approvalId ?? null, input.approvalTitle || "", input.fileName || "", input.fileType || "",
     input.graphicType ?? null],
  );
  return { ok: true, value: { media: (await getMediaRow(db, r.rows[0].id))!, warnings: [] } };
}

export async function updateMedia(
  db: Db, id: string, input: MediaInput,
): Promise<Result<{ media: MediaRow; warnings: string[] }>> {
  const current = await getMediaRow(db, id);
  if (!current) return fail("Media not found.");
  const status = resolveMediaStatus(current, input);
  if (!status.ok) return status;
  const patch: Record<string, unknown> = { ...input, status: status.value };
  const vals: unknown[] = [];
  const sets = setClause(patch, MEDIA_COLUMNS, vals);
  // A date moved by hand stays put when the event's date moves later.
  if ("gatherDate" in input && (input.gatherDate ?? null) !== current.gatherDate) sets.push("due_edited = true");
  vals.push(id);
  await db.query(`UPDATE media_assets SET ${sets.join(", ")}, updated_at = now() WHERE id = $${vals.length}`, vals);
  const media = (await getMediaRow(db, id))!;
  const w = lateMediaWarning(media.gatherDate, media.itemPublishDate);
  return { ok: true, value: { media, warnings: w ? [w] : [] } };
}

export async function deleteMedia(db: Db, id: string): Promise<Result<true>> {
  const r = await db.query("DELETE FROM media_assets WHERE id = $1", [id]);
  return r.rowCount ? { ok: true, value: true } : fail("Media not found.");
}

// ── Dashboard ────────────────────────────────────────────────────────────────

export async function dashboardSummary(db: Db, today: string) {
  const until = addDays(today, UPCOMING_DAYS - 1);
  const counts = await db.query("SELECT status, count(*) AS n FROM content_items GROUP BY status");
  const byStatus: Record<string, number> = {};
  for (const s of CONTENT_STATUSES) byStatus[s] = 0;
  for (const r of counts.rows) byStatus[r.status] = Number(r.n);
  const posts = await listContent(db, { from: today, to: until });
  const capture = await listMedia(db, { from: today, to: until });
  const upcomingEvents = (await db.query(
    `SELECT e.*, (SELECT COALESCE(array_agg(DISTINCT l.calendar_id ORDER BY l.calendar_id), '{}') FROM breeze_links l WHERE l.event_id = e.id) AS breeze_calendar_ids, (SELECT g.name FROM event_groups g WHERE g.id = e.group_id) AS group_name, (SELECT g.details FROM event_groups g WHERE g.id = e.group_id) AS group_details FROM events e
      WHERE NOT e.archived AND e.kind = 'event' AND COALESCE(e.end_date, e.start_date) >= $1
      ORDER BY e.start_date NULLS LAST LIMIT 8`,
    [today],
  )).rows.map(eventOf);
  return { today, until, byStatus, posts, capture, upcomingEvents };
}

export async function dashboardGaps(db: Db, today: string): Promise<{ today: string; gaps: Gap[] }> {
  // A post of a grouped event counts the group's graphics as its media.
  const groupGraphics = new Map<string, number>(
    (await db.query(
      `SELECT e.id, count(ma.id)::int AS n FROM events e JOIN media_assets ma ON ma.group_id = e.group_id GROUP BY e.id`,
    )).rows.map((r) => [r.id as string, r.n as number]));
  const items = (await listContent(db, {})).map((i) => ({
    id: i.id, publishDate: i.publishDate, status: i.status, noMediaNeeded: i.noMediaNeeded,
    mediaCount: i.mediaTotal + i.attachmentCount + (i.eventId ? groupGraphics.get(i.eventId) ?? 0 : 0),
  }));
  // A group's graphics follow its group: alive while it has a non-archived event that is not over.
  const liveGroups = new Set<string>((await db.query(
    `SELECT DISTINCT group_id FROM events WHERE group_id IS NOT NULL AND NOT archived AND breeze_missing_since IS NULL
        AND COALESCE(end_date, start_date) >= $1`, [today])).rows.map((r) => r.group_id as string));
  // One row per event: its post and graphic counts (its own and its group's), for the event gaps.
  const evRows = (await db.query(
    `SELECT e.id, e.name, e.source, e.start_date, e.archived, e.breeze_missing_since,
            (SELECT count(*) FROM content_items ci WHERE ci.event_id = e.id AND ci.status <> 'cancelled')::int AS items,
            (SELECT count(*) FROM media_assets ma WHERE ma.event_id = e.id
                OR (e.group_id IS NOT NULL AND ma.group_id = e.group_id))::int AS graphics
       FROM events e`,
  )).rows;
  const events: GapEvent[] = evRows.map((r) => ({
    id: r.id, name: r.name, source: r.source, startDate: r.start_date ?? null, missing: !!r.breeze_missing_since,
    archived: !!r.archived, itemCount: r.items, graphicCount: r.graphics,
  }));
  const live = new Map(events.map((e) => [e.id, !e.archived && !e.missing]));
  const media = (await listMedia(db, {})).map((m) => ({
    id: m.id, contentItemId: m.contentItemId, gatherDate: m.gatherDate, status: m.status,
    itemPublishDate: m.itemPublishDate, itemStatus: m.itemStatus,
    eventLive: m.onEvent ? !!(m.eventId && live.get(m.eventId)) : true,
    onGroup: !!m.groupId, groupLive: !!(m.groupId && liveGroups.has(m.groupId)),
  }));
  return { today, gaps: computeGaps(items, media, today, GAP_THRESHOLDS, events) };
}

// ── Duplicating an event ─────────────────────────────────────────────────────

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to + "T12:00:00Z") - Date.parse(from + "T12:00:00Z")) / 86400000);
}
const shift = (d: string | null, n: number) => (d ? addDays(d, n) : null);

/**
 * Copy an event, its posts and their media to new dates — Kids Camp 2026 into
 * 2027. Every date moves by the same offset. Copies start over: posts as Idea
 * (Planned if they have a brief), media as Needed/Scheduled with no file.
 * Occurrences of recurring posts are left out; the recurrence makes its own.
 */
export async function duplicateEvent(
  db: Db, id: string, input: { name: string; startDate?: string | null; shiftDays?: number | null }, createdBy: string,
): Promise<Result<{ event: EventRow; items: number; media: number }>> {
  const src = await db.query(`SELECT e.*, (SELECT COALESCE(array_agg(DISTINCT l.calendar_id ORDER BY l.calendar_id), '{}') FROM breeze_links l WHERE l.event_id = e.id) AS breeze_calendar_ids, (SELECT g.name FROM event_groups g WHERE g.id = e.group_id) AS group_name, (SELECT g.details FROM event_groups g WHERE g.id = e.group_id) AS group_details FROM events e WHERE e.id = $1`, [id]);
  if (!src.rowCount) return fail("Event not found.");
  const e = eventOf(src.rows[0]);
  if (!input.name) return fail("Give the copy a name.");
  let offset: number;
  if (input.startDate && e.startDate) offset = daysBetween(e.startDate, input.startDate);
  else if (input.shiftDays != null && Number.isInteger(input.shiftDays)) offset = input.shiftDays;
  else return fail(e.startDate ? "Pick the new start date." : "Say how many days later the copies should be.");

  const created = await createEvent(db, {
    name: input.name, kind: e.kind === "series" ? "event" : e.kind, color: e.color,
    startDate: shift(e.startDate, offset), endDate: shift(e.endDate, offset), ownerEmail: e.ownerEmail, notes: e.notes,
  });
  const items = await db.query(
    "SELECT * FROM content_items WHERE event_id = $1 AND status <> 'cancelled' AND recurrence_id IS NULL ORDER BY publish_date",
    [id],
  );
  let mediaCount = 0;
  for (const it of items.rows) {
    const r = await db.query(
      `INSERT INTO content_items (title, event_id, platforms, publish_date, publish_time, status, owner_email, brief,
                                  caption, no_media_needed, caption_mode, captions, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [it.title, created.id, it.platforms, shift(it.publish_date, offset), it.publish_time, it.brief ? "planned" : "idea",
       it.owner_email, it.brief, it.caption, it.no_media_needed, it.caption_mode, it.captions, createdBy],
    );
    const media = await db.query("SELECT * FROM media_assets WHERE content_item_id = $1 ORDER BY created_at", [it.id]);
    for (const m of media.rows) {
      const gather = shift(m.gather_date, offset);
      // Attachments are files, so they come along as they are; things to
      // collect start over.
      const att = m.kind === "attachment";
      await db.query(
        `INSERT INTO media_assets (content_item_id, description, type, gather_date, gather_location, assignee_email, status, notes,
                                   kind, position, approval_id, approval_title, file_link, file_name, file_type)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [r.rows[0].id, m.description, m.type, att ? null : gather, m.gather_location, m.assignee_email,
         att ? "edited" : gather ? "scheduled" : "needed", m.notes, m.kind, m.position,
         att ? m.approval_id : null, att ? m.approval_title : "", att ? m.file_link : "", att ? m.file_name : "", att ? m.file_type : ""],
      );
      mediaCount++;
    }
  }
  return { ok: true, value: { event: created, items: items.rowCount || 0, media: mediaCount } };
}

// ── Splitting ────────────────────────────────────────────────────────────────

/**
 * Platforms of one post went out at different times in Metricool, so the post
 * becomes one post per time. The first (earliest) group stays on `id`; each later
 * group gets a copy that takes its networks' captions, attachments and links.
 */
export async function splitContent(
  db: Pool, id: string, groups: Array<{ scheduledFor: string; networks: string[] }>,
): Promise<Result<{ kept: ContentRow; created: ContentRow[] }>> {
  const item = await getContentRow(db, id);
  if (!item) return fail("Post not found.");
  if (groups.length < 2) return fail("Nothing to split.");
  const split = (scheduledFor: string) => ({ date: scheduledFor.slice(0, 10), time: scheduledFor.slice(11, 16) || null });
  const captionFor = (networks: string[]) => item.captionMode === "separate"
    ? Object.fromEntries(Object.entries(item.captions).filter(([n]) => networks.includes(n))) : item.captions;
  const client = await db.connect();
  const createdIds: string[] = [];
  try {
    await client.query("BEGIN");
    for (const g of groups.slice(1)) {
      const when = split(g.scheduledFor);
      const r = await client.query(
        `INSERT INTO content_items (title, event_id, platforms, publish_date, publish_time, status, owner_email,
                                    brief, caption, no_media_needed, caption_mode, captions, drafting, source_ref, phase,
                                    created_by, split_from, split_at)
         SELECT title, event_id, $2, $3, $4, status, owner_email, brief, caption, no_media_needed,
                caption_mode, $5, drafting, source_ref, phase, created_by, id, now()
           FROM content_items WHERE id = $1 RETURNING id`,
        [id, g.networks, when.date, when.time, captionFor(g.networks)]);
      const newId: string = r.rows[0].id;
      createdIds.push(newId);
      // Only attachments travel: a gathering task belongs to the post it was set for.
      await client.query(
        `INSERT INTO media_assets (content_item_id, description, type, gather_date, gather_location, assignee_email,
                                   status, file_link, notes, approval_id, approval_title, file_name, file_type,
                                   kind, position, from_template)
         SELECT $2, description, type, gather_date, gather_location, assignee_email, status, file_link, notes,
                approval_id, approval_title, file_name, file_type, kind, position, from_template
           FROM media_assets WHERE content_item_id = $1 AND kind = 'attachment'`, [id, newId]);
      await client.query(
        // The group's networks identify its links; the stored time may be stale, so refresh it.
        `UPDATE metricool_links SET content_item_id = $1, scheduled_for = $4
          WHERE content_item_id = $2 AND network = ANY($3)`,
        [newId, id, g.networks, g.scheduledFor.slice(0, 16)]);
    }
    const first = groups[0], when = split(first.scheduledFor);
    await client.query(
      `UPDATE content_items SET platforms = $2, captions = $3, publish_date = $4, publish_time = $5,
              detached = detached OR recurrence_id IS NOT NULL, updated_at = now()
        WHERE id = $1`,
      [id, first.networks, captionFor(first.networks), when.date, when.time]);
    await client.query(
      `UPDATE metricool_links SET scheduled_for = $3 WHERE content_item_id = $1 AND network = ANY($2)`,
      [id, first.networks, first.scheduledFor.slice(0, 16)]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
  const kept = (await getContentRow(db, id))!;
  const created = await Promise.all(createdIds.map(async (cid) => (await getContentRow(db, cid))!));
  return { ok: true, value: { kept, created } };
}
