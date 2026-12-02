// A check: read Breeze and PCO completely, then (and only then) refresh the caches and
// link exact matches. A partial read changes nothing but the run's own record.
import { Pool } from "pg";
import type { BreezeEvent, BreezeForm, FetchFn, PcoInstance, PcoSignup } from "./types";
import { loadConfig } from "./settings";
import { listEvents, listForms } from "./breeze";
import { listInstances, listSignups } from "./pco";
import { matchEvents, matchForms, MatchBreeze } from "./match";
import { todayLocal, addMonths } from "./time";
import { eventFromRow, instanceFromRow, locationNames, toSnapshot } from "./store";

export interface RunDeps { fetchFn?: FetchFn; sleep?: (ms: number) => Promise<void>; now?: Date }
export interface RunResult { ok: boolean; error: string; linked: number }

// Breeze allows about 20 requests a minute.
const BREEZE_GAP_MS = 3500;
let running = false;

export function isRunning(): boolean {
  return running;
}

type AnyDb = Pool | import("pg").PoolClient;

/** Which Breeze calendars are read into which PCO calendars, as one comparable string. */
export async function mappingKey(db: AnyDb): Promise<string> {
  const rows = (await db.query(
    "SELECT breeze_calendar_id, pco_calendar_id FROM calendar_map WHERE NOT ignored AND pco_calendar_id <> '' ORDER BY breeze_calendar_id"
  )).rows;
  return JSON.stringify(rows.map((r: any) => [r.breeze_calendar_id, r.pco_calendar_id]));
}

export async function lastRun(db: AnyDb): Promise<{ at: string; ok: boolean; error: string; mapping: string } | null> {
  const r = await db.query("SELECT finished_at, ok, error, mapping FROM runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1");
  if (!r.rows[0]) return null;
  const x = r.rows[0];
  return { at: new Date(x.finished_at).toISOString(), ok: !!x.ok, error: x.error, mapping: x.mapping };
}

/** Downloads need a successful check of the calendars as they are mapped right now. */
export async function downloadBlocker(db: AnyDb): Promise<string | null> {
  const run = await lastRun(db);
  if (!run?.ok) return "Check again first — the last check didn't finish";
  if (run.mapping !== (await mappingKey(db))) return "The calendar mapping changed — check again first";
  return null;
}

export async function runCheck(db: Pool, deps: RunDeps = {}): Promise<RunResult> {
  if (running) return { ok: false, error: "A check is already running", linked: 0 };
  running = true;
  try {
    return await check(db, deps);
  } finally {
    running = false;
  }
}

async function check(db: Pool, deps: RunDeps): Promise<RunResult> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const runId = (await db.query("INSERT INTO runs DEFAULT VALUES RETURNING id")).rows[0].id;
  const finish = async (ok: boolean, error: string, linked = 0): Promise<RunResult> => {
    await db.query("UPDATE runs SET finished_at = now(), ok = $2, error = $3 WHERE id = $1", [runId, ok, error]);
    return { ok, error, linked };
  };

  const cfg = await loadConfig(db);
  if (!cfg.breeze || !cfg.pco) return finish(false, "Breeze or Planning Center isn't set up");
  const maps = (await db.query(
    "SELECT breeze_calendar_id, pco_calendar_id FROM calendar_map WHERE NOT ignored AND pco_calendar_id <> '' ORDER BY breeze_calendar_id"
  )).rows as Array<{ breeze_calendar_id: string; pco_calendar_id: string }>;
  // Same shape as mappingKey, from the very rows this check reads.
  await db.query("UPDATE runs SET mapping = $2 WHERE id = $1", [runId, JSON.stringify(maps.map((m) => [m.breeze_calendar_id, m.pco_calendar_id]))]);
  const from = todayLocal(cfg.timezone, deps.now);
  const to = addMonths(from, cfg.horizonMonths);

  let events: BreezeEvent[] = [];
  let forms: BreezeForm[] = [];
  let instances: PcoInstance[] = [];
  let signups: PcoSignup[] = [];
  try {
    for (const m of maps) {
      events.push(...(await listEvents(cfg.breeze, m.breeze_calendar_id, from, to, deps.fetchFn)));
      await sleep(BREEZE_GAP_MS);
    }
    forms = await listForms(cfg.breeze, deps.fetchFn);
    const pcoDeps = { fetchFn: deps.fetchFn, sleep };
    for (const pcoCal of [...new Set(maps.map((m) => m.pco_calendar_id))])
      instances.push(...(await listInstances(cfg.pco, pcoCal, from, to, cfg.timezone, pcoDeps)));
    signups = await listSignups(cfg.pco, pcoDeps);
  } catch (e) {
    return finish(false, e instanceof Error ? e.message : String(e));
  }
  // An event Breeze lists twice (same instance id) would break the cache's key.
  events = [...new Map(events.map((e) => [e.instanceId, e])).values()];

  const client = await db.connect();
  let linked = 0;
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM breeze_events");
    for (const e of events)
      await client.query(
        `INSERT INTO breeze_events (instance_id, series_id, calendar_id, name, start_local, end_local, all_day, location_ids)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [e.instanceId, e.seriesId, e.calendarId, e.name, e.startLocal, e.endLocal, e.allDay, e.locationIds]
      );
    for (const id of new Set(events.flatMap((e) => e.locationIds)))
      await client.query("INSERT INTO breeze_locations (location_id) VALUES ($1) ON CONFLICT DO NOTHING", [id]);
    await client.query("DELETE FROM breeze_forms");
    for (const f of forms)
      await client.query("INSERT INTO breeze_forms VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [f.formId, f.name, f.slug, f.createdOn]);
    await client.query("DELETE FROM pco_instances");
    for (const p of instances)
      await client.query("INSERT INTO pco_instances VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING",
        [p.id, p.eventId, p.calendarId, p.name, p.startLocal, p.allDay, p.url]);
    await client.query("DELETE FROM pco_signups");
    for (const s of signups)
      await client.query("INSERT INTO pco_signups VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [s.id, s.name, s.url]);

    linked += await linkEvents(client);
    linked += await linkForms(client);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    client.release();
    return finish(false, e instanceof Error ? e.message : String(e));
  }
  client.release();
  return finish(true, "", linked);
}

async function linkEvents(client: any): Promise<number> {
  const names = await locationNames(client);
  const rows = (await client.query(
    `SELECT e.*, m.pco_calendar_id, l.state, l.snapshot
       FROM breeze_events e
       JOIN calendar_map m ON m.breeze_calendar_id = e.calendar_id
       LEFT JOIN event_links l ON l.breeze_instance_id = e.instance_id
      WHERE l.breeze_instance_id IS NULL OR l.state = 'sent'`
  )).rows;
  const breeze: MatchBreeze[] = rows.map((r: any) => ({
    breezeId: r.instance_id, name: r.name, startLocal: r.start_local, allDay: r.all_day, pcoCalendarId: r.pco_calendar_id,
    sent: r.state === "sent" ? { name: r.snapshot.name, startLocal: r.snapshot.startLocal, allDay: r.snapshot.allDay } : null,
  }));
  const pco = (await client.query(
    `SELECT * FROM pco_instances WHERE id NOT IN (SELECT pco_instance_id FROM event_links WHERE pco_instance_id IS NOT NULL)`
  )).rows.map(instanceFromRow) as PcoInstance[];
  const notSame = new Set<string>((await client.query("SELECT breeze_instance_id || '|' || pco_instance_id k FROM not_same")).rows.map((r: any) => r.k));
  const { links } = matchEvents({ breeze, pco, notSame });
  const byId = new Map(rows.map((r: any) => [r.instance_id, r]));
  const pcoById = new Map<string, PcoInstance>(pco.map((p: PcoInstance) => [p.id, p]));
  for (const l of links) {
    // A sent event's PCO copy is what was in the file, so keep the sent snapshot: a Breeze
    // edit made after sending then shows under Changed instead of vanishing.
    const row: any = byId.get(l.breezeId);
    const snap = row.state === "sent" ? row.snapshot : toSnapshot(eventFromRow(row), names);
    await client.query(
      `INSERT INTO event_links (breeze_instance_id, state, pco_instance_id, pco_event_id, snapshot, linked_at, breeze_calendar_id)
       VALUES ($1,'linked',$2,$3,$4,now(),$5)
       ON CONFLICT (breeze_instance_id) DO UPDATE
         SET state='linked', pco_instance_id=$2, pco_event_id=$3, snapshot=$4, linked_at=now(), breeze_calendar_id=$5`,
      [l.breezeId, l.pcoId, pcoById.get(l.pcoId)!.eventId, JSON.stringify(snap), row.calendar_id]
    );
  }
  return links.length;
}

async function linkForms(client: any): Promise<number> {
  const forms = (await client.query(
    `SELECT f.* FROM breeze_forms f JOIN form_choices c ON c.form_id = f.form_id AND c.counts
      WHERE f.form_id NOT IN (SELECT form_id FROM form_links)`
  )).rows.map((r: any) => ({ formId: r.form_id, name: r.name, slug: r.slug, createdOn: r.created_on }));
  const signups = (await client.query(
    "SELECT * FROM pco_signups WHERE id NOT IN (SELECT pco_signup_id FROM form_links)"
  )).rows as PcoSignup[];
  const notSame = new Set<string>((await client.query(
    "SELECT substr(breeze_instance_id, 6) || '|' || pco_instance_id k FROM not_same WHERE breeze_instance_id LIKE 'form:%'"
  )).rows.map((r: any) => r.k));
  const { links } = matchForms(forms, signups, notSame);
  for (const l of links)
    await client.query("INSERT INTO form_links (form_id, pco_signup_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [l.breezeId, l.pcoId]);
  return links.length;
}
