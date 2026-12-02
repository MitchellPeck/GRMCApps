// What the page shows, computed from the cache and link tables on every request,
// so a button's effect is visible without waiting for the next check.
import { Pool } from "pg";
import type { BreezeEvent, EventSnapshot } from "./types";
import { loadConfig } from "./settings";
import { lastRun, isRunning, downloadBlocker, mappingKey } from "./run";
import { matchEvents, matchForms, MatchBreeze } from "./match";
import { todayLocal } from "./time";
import { breezeFormUrl } from "./breeze";
import { pcoEventUrl } from "./pco";
import { Db, eventFromRow, instanceFromRow, locationNames, toSnapshot } from "./store";

export const SENT_GRACE_DAYS = 7;
const FIELDS: Array<keyof EventSnapshot> = ["name", "startLocal", "endLocal", "allDay", "location"];

export interface Diff { field: keyof EventSnapshot; from: unknown; to: unknown }
export interface Status {
  lastRun: { at: string; ok: boolean; error: string } | null;
  running: boolean;
  canDownload: boolean;
  /** The mapping was changed after the last successful check. */
  mappingChanged: boolean;
  newEvents: Array<{ calendarId: string; breezeName: string; pcoCalendarName: string; count: number }>;
  waiting: Array<{ downloadId: number; calendarId: string; breezeName: string; createdAt: string; count: number }>;
  sentNotFound: Array<{ breezeId: string; name: string; startLocal: string; sentAt: string }>;
  changed: Array<{ breezeId: string; name: string; startLocal: string; removed: boolean;
    /** Not in this check because its calendar is no longer synced — it may still exist in Breeze. */
    unmapped: boolean; diffs: Diff[]; pcoUrl: string | null }>;
  needsLook: Array<{ breezeId: string; name: string; startLocal: string; candidates: Array<{ pcoId: string; name: string; startLocal: string; url: string }> }>;
  formsToSort: Array<{ formId: string; name: string; url: string }>;
  formsMissing: Array<{ formId: string; name: string; url: string }>;
  formsNeedsLook: Array<{ formId: string; name: string; url: string; candidates: Array<{ pcoId: string; name: string; url: string }> }>;
  unnamedLocations: number;
}

/**
 * Not-yet-linked Breeze events on mapped calendars (unsent, and sent but not seen in PCO),
 * with their PCO near-miss candidates. `held` = unsent events that aren't "new".
 */
async function unlinked(db: Db) {
  const rows = (await db.query(
    `SELECT e.*, m.pco_calendar_id, l.state, l.snapshot FROM breeze_events e
       JOIN calendar_map m ON m.breeze_calendar_id = e.calendar_id AND NOT m.ignored AND m.pco_calendar_id <> ''
       LEFT JOIN event_links l ON l.breeze_instance_id = e.instance_id
      WHERE l.breeze_instance_id IS NULL OR l.state = 'sent'
      ORDER BY e.start_local, e.name`
  )).rows;
  const pco = (await db.query(
    "SELECT * FROM pco_instances WHERE id NOT IN (SELECT pco_instance_id FROM event_links WHERE pco_instance_id IS NOT NULL)"
  )).rows.map(instanceFromRow);
  const notSame = new Set<string>((await db.query("SELECT breeze_instance_id || '|' || pco_instance_id k FROM not_same")).rows.map((r: any) => r.k));
  const breeze: MatchBreeze[] = rows.map((r: any) => ({
    breezeId: r.instance_id, name: r.name, startLocal: r.start_local, allDay: r.all_day, pcoCalendarId: r.pco_calendar_id,
    sent: r.state === "sent" ? { name: r.snapshot.name, startLocal: r.snapshot.startLocal, allDay: r.snapshot.allDay } : null,
  }));
  // Exact matches are linked by the check; anything matchEvents would link or offer is not "new".
  const { links, nearMisses } = matchEvents({ breeze, pco, notSame });
  const held = new Set([...links.map((l) => l.breezeId), ...nearMisses.map((n) => n.breezeId)]);
  const unsent = rows.filter((r: any) => r.state === null);
  return { rows, unsent, nearMisses, held };
}

export async function newEventsFor(db: Db, calendarId: string, now: Date = new Date()): Promise<BreezeEvent[]> {
  const cfg = await loadConfig(db);
  const today = todayLocal(cfg.timezone, now);
  const { unsent, held } = await unlinked(db);
  return unsent
    .filter((r: any) => r.calendar_id === calendarId && !held.has(r.instance_id) && r.start_local.slice(0, 10) >= today)
    .map(eventFromRow);
}

export async function buildStatus(db: Pool, now: Date = new Date()): Promise<Status> {
  const cfg = await loadConfig(db);
  const today = todayLocal(cfg.timezone, now);
  const names = await locationNames(db);
  const run = await lastRun(db);
  const maps = (await db.query("SELECT * FROM calendar_map WHERE NOT ignored AND pco_calendar_id <> '' ORDER BY breeze_name")).rows;
  const calName = new Map<string, string>(
    (await db.query("SELECT breeze_calendar_id, breeze_name FROM calendar_map")).rows.map((r: any) => [r.breeze_calendar_id, r.breeze_name])
  );

  const { rows, unsent, nearMisses, held } = await unlinked(db);
  const fresh = unsent.filter((r: any) => !held.has(r.instance_id) && r.start_local.slice(0, 10) >= today);
  const newEvents = maps
    .map((m: any) => ({
      calendarId: m.breeze_calendar_id, breezeName: m.breeze_name, pcoCalendarName: m.pco_calendar_name,
      count: fresh.filter((r: any) => r.calendar_id === m.breeze_calendar_id).length,
    }))
    .filter((x: any) => x.count > 0);

  const byId = new Map<string, any>(rows.map((r: any) => [r.instance_id, r]));
  const pcoById = new Map<string, any>((await db.query("SELECT * FROM pco_instances")).rows.map((r: any) => [r.id, r]));
  const needsLook = nearMisses
    .filter((n) => byId.get(n.breezeId).start_local.slice(0, 10) >= today)
    .map((n) => {
      const r = byId.get(n.breezeId);
      return {
        breezeId: n.breezeId, name: r.name, startLocal: r.start_local,
        candidates: n.candidates.map((c) => ({ pcoId: c.id, name: c.name, startLocal: c.startLocal, url: c.url })),
      };
    });

  const waiting = (await db.query(
    `SELECT d.id, d.calendar_id, d.created_at, count(*)::int n FROM downloads d
       JOIN event_links l ON l.download_id = d.id AND l.state = 'sent'
      WHERE d.released_at IS NULL GROUP BY d.id ORDER BY d.id`
  )).rows.map((r: any) => ({
    downloadId: Number(r.id), calendarId: r.calendar_id, breezeName: calName.get(r.calendar_id) ?? r.calendar_id,
    createdAt: new Date(r.created_at).toISOString(), count: r.n,
  }));

  const looking = new Set(needsLook.map((n) => n.breezeId));
  const cutoff = new Date(now.getTime() - SENT_GRACE_DAYS * 864e5);
  const links = (await db.query("SELECT * FROM event_links ORDER BY snapshot->>'startLocal'")).rows;
  const current = new Map<string, any>(
    (await db.query("SELECT e.* FROM breeze_events e")).rows.map((r: any) => [r.instance_id, r])
  );
  const sentNotFound = links
    // A sent event with a possible PCO copy is in Needs a look instead.
    .filter((l: any) => l.state === "sent" && new Date(l.sent_at) < cutoff && current.has(l.breeze_instance_id) && !looking.has(l.breeze_instance_id))
    .map((l: any) => ({ breezeId: l.breeze_instance_id, name: l.snapshot.name, startLocal: l.snapshot.startLocal, sentAt: new Date(l.sent_at).toISOString() }));

  const synced = new Set<string>(maps.map((m: any) => m.breeze_calendar_id));
  const changed: Status["changed"] = [];
  for (const l of links) {
    const s: EventSnapshot = l.snapshot;
    const pcoUrl = l.pco_event_id ? pcoEventUrl(l.pco_event_id) : null;
    const cur = current.get(l.breeze_instance_id);
    if (!cur) {
      if (s.startLocal.slice(0, 10) >= today)
        changed.push({ breezeId: l.breeze_instance_id, name: s.name, startLocal: s.startLocal, removed: true,
          unmapped: !!l.breeze_calendar_id && !synced.has(l.breeze_calendar_id), diffs: [], pcoUrl });
      continue;
    }
    if (l.state !== "linked") continue;
    const now2 = toSnapshot(eventFromRow(cur), names);
    if (now2.startLocal.slice(0, 10) < today && s.startLocal.slice(0, 10) < today) continue;
    const diffs = FIELDS.filter((f) => (s[f] ?? null) !== (now2[f] ?? null)).map((f) => ({ field: f, from: s[f] ?? null, to: now2[f] ?? null }));
    if (diffs.length) changed.push({ breezeId: l.breeze_instance_id, name: now2.name, startLocal: now2.startLocal, removed: false, unmapped: false, diffs, pcoUrl });
  }

  // Forms
  const sub = cfg.breeze?.subdomain ?? "";
  const formUrl = (slug: string) => (sub ? breezeFormUrl(sub, slug) : "");
  const forms = (await db.query(
    `SELECT f.*, c.counts, fl.pco_signup_id FROM breeze_forms f
       LEFT JOIN form_choices c ON c.form_id = f.form_id
       LEFT JOIN form_links fl ON fl.form_id = f.form_id
      ORDER BY f.created_on DESC, f.name`
  )).rows;
  const formsToSort = forms.filter((f: any) => f.counts === null).map((f: any) => ({ formId: f.form_id, name: f.name, url: formUrl(f.slug) }));
  const open = forms.filter((f: any) => f.counts === true && !f.pco_signup_id);
  const signups = (await db.query("SELECT * FROM pco_signups WHERE id NOT IN (SELECT pco_signup_id FROM form_links)")).rows;
  const formNotSame = new Set<string>((await db.query(
    "SELECT substr(breeze_instance_id, 6) || '|' || pco_instance_id k FROM not_same WHERE breeze_instance_id LIKE 'form:%'"
  )).rows.map((r: any) => r.k));
  const fm = matchForms(open.map((f: any) => ({ formId: f.form_id, name: f.name, slug: f.slug, createdOn: f.created_on })), signups, formNotSame);
  const fHeld = new Set([...fm.links.map((l) => l.breezeId), ...fm.nearMisses.map((n) => n.breezeId)]);
  const formsMissing = open.filter((f: any) => !fHeld.has(f.form_id)).map((f: any) => ({ formId: f.form_id, name: f.name, url: formUrl(f.slug) }));
  const formById = new Map<string, any>(open.map((f: any) => [f.form_id, f]));
  const formsNeedsLook = fm.nearMisses.map((n) => {
    const f = formById.get(n.breezeId);
    return { formId: f.form_id, name: f.name, url: formUrl(f.slug), candidates: n.candidates.map((c) => ({ pcoId: c.id, name: c.name, url: c.url })) };
  });

  const unnamedLocations = (await db.query("SELECT count(*)::int n FROM breeze_locations WHERE btrim(name) = ''")).rows[0].n;

  return {
    lastRun: run, running: isRunning(), canDownload: !(await downloadBlocker(db)),
    mappingChanged: !!run?.ok && run.mapping !== (await mappingKey(db)),
    newEvents, waiting, sentNotFound, changed, needsLook, formsToSort, formsMissing, formsNeedsLook, unnamedLocations,
  };
}
