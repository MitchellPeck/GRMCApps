// What the page's buttons do. Each touches only this app's own tables.
import { Pool } from "pg";
import { loadConfig } from "./settings";
import { downloadBlocker } from "./run";
import { newEventsFor } from "./views";
import { buildIcs } from "./ics";
import { todayLocal } from "./time";
import { eventFromRow, locationNames, toSnapshot } from "./store";

export type Result<T = {}> = ({ ok: true } & T) | { ok: false; error: string };

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "calendar";
}

export async function createDownload(
  db: Pool, calendarId: string, now: Date = new Date()
): Promise<Result<{ filename: string; ics: string; downloadId: number }>> {
  const blocked = await downloadBlocker(db);
  if (blocked) return { ok: false, error: blocked };
  const cfg = await loadConfig(db);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // Locking the calendar's row serialises downloads, so two clicks can't both take the same events.
    const cal = (await client.query(
      "SELECT breeze_name FROM calendar_map WHERE breeze_calendar_id = $1 AND NOT ignored AND pco_calendar_id <> '' FOR UPDATE", [calendarId]
    )).rows[0];
    if (!cal) { await client.query("ROLLBACK"); return { ok: false, error: "That calendar isn't mapped" }; }
    const events = await newEventsFor(client, calendarId, now);
    if (!events.length) { await client.query("ROLLBACK"); return { ok: false, error: "Nothing new to import" }; }
    const names = await locationNames(client);
    const downloadId = Number((await client.query("INSERT INTO downloads (calendar_id) VALUES ($1) RETURNING id", [calendarId])).rows[0].id);
    const items = events.map((e) => ({ instanceId: e.instanceId, ...toSnapshot(e, names) }));
    for (const it of items) {
      const { instanceId, ...snap } = it;
      await client.query(
        "INSERT INTO event_links (breeze_instance_id, state, download_id, sent_at, snapshot, breeze_calendar_id) VALUES ($1,'sent',$2,now(),$3,$4)",
        [instanceId, downloadId, JSON.stringify(snap), calendarId]
      );
    }
    await client.query("COMMIT");
    const filename = `breeze-${slug(cal.breeze_name)}-${todayLocal(cfg.timezone, now)}.ics`;
    return { ok: true, filename, ics: buildIcs(items, cfg.timezone, now), downloadId };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

/** "Didn't import this file": events from it that haven't shown up in PCO go back to New. */
export async function releaseDownload(db: Pool, downloadId: number): Promise<Result> {
  await db.query("DELETE FROM event_links WHERE download_id = $1 AND state = 'sent'", [downloadId]);
  await db.query("UPDATE downloads SET released_at = now() WHERE id = $1", [downloadId]);
  return { ok: true };
}

export async function sendAgain(db: Pool, breezeId: string): Promise<Result> {
  await db.query("DELETE FROM event_links WHERE breeze_instance_id = $1 AND state = 'sent'", [breezeId]);
  return { ok: true };
}

export async function sameEvent(db: Pool, breezeId: string, pcoId: string): Promise<Result> {
  const p = (await db.query("SELECT * FROM pco_instances WHERE id = $1", [pcoId])).rows[0];
  const e = (await db.query("SELECT * FROM breeze_events WHERE instance_id = $1", [breezeId])).rows[0];
  if (!p || !e) return { ok: false, error: "That event isn't there any more — check again" };
  const taken = (await db.query("SELECT 1 FROM event_links WHERE pco_instance_id = $1 AND breeze_instance_id <> $2", [pcoId, breezeId])).rows[0];
  if (taken) return { ok: false, error: "That Planning Center event is already matched to another Breeze event" };
  // A sent event's PCO copy came from the file: keep that copy so later Breeze edits show as changes.
  const sent = (await db.query("SELECT snapshot FROM event_links WHERE breeze_instance_id = $1 AND state = 'sent'", [breezeId])).rows[0];
  const snap = sent ? sent.snapshot : toSnapshot(eventFromRow(e), await locationNames(db));
  await db.query(
    `INSERT INTO event_links (breeze_instance_id, state, pco_instance_id, pco_event_id, snapshot, linked_at, breeze_calendar_id)
     VALUES ($1,'linked',$2,$3,$4,now(),$5)
     ON CONFLICT (breeze_instance_id) DO UPDATE SET state='linked', pco_instance_id=$2, pco_event_id=$3, snapshot=$4, linked_at=now(), breeze_calendar_id=$5`,
    [breezeId, pcoId, p.event_id, JSON.stringify(snap), e.calendar_id]
  );
  return { ok: true };
}

export async function differentEvent(db: Pool, breezeId: string, pcoId: string): Promise<Result> {
  await db.query("INSERT INTO not_same VALUES ($1,$2) ON CONFLICT DO NOTHING", [breezeId, pcoId]);
  return { ok: true };
}

/** "I fixed it in PCO": take Breeze as it is now; a removed event's link goes away. */
export async function markDone(db: Pool, breezeId: string): Promise<Result> {
  const e = (await db.query("SELECT * FROM breeze_events WHERE instance_id = $1", [breezeId])).rows[0];
  if (!e) {
    await db.query("DELETE FROM event_links WHERE breeze_instance_id = $1", [breezeId]);
    return { ok: true };
  }
  const snap = toSnapshot(eventFromRow(e), await locationNames(db));
  await db.query("UPDATE event_links SET snapshot = $2 WHERE breeze_instance_id = $1", [breezeId, JSON.stringify(snap)]);
  return { ok: true };
}

export async function sortForm(db: Pool, formId: string, counts: boolean): Promise<Result> {
  await db.query("INSERT INTO form_choices VALUES ($1,$2) ON CONFLICT (form_id) DO UPDATE SET counts = $2", [formId, counts]);
  return { ok: true };
}

export async function sameSignup(db: Pool, formId: string, signupId: string): Promise<Result> {
  const taken = (await db.query("SELECT 1 FROM form_links WHERE pco_signup_id = $1 AND form_id <> $2", [signupId, formId])).rows[0];
  if (taken) return { ok: false, error: "That signup is already matched to another form" };
  await db.query(
    "INSERT INTO form_links (form_id, pco_signup_id) VALUES ($1,$2) ON CONFLICT (form_id) DO UPDATE SET pco_signup_id = $2, linked_at = now()",
    [formId, signupId]
  );
  return { ok: true };
}

export async function differentSignup(db: Pool, formId: string, signupId: string): Promise<Result> {
  await db.query("INSERT INTO not_same VALUES ($1,$2) ON CONFLICT DO NOTHING", [`form:${formId}`, signupId]);
  return { ok: true };
}

export async function nameLocation(db: Pool, locationId: string, name: string): Promise<Result> {
  await db.query(
    "INSERT INTO breeze_locations VALUES ($1,$2) ON CONFLICT (location_id) DO UPDATE SET name = $2",
    [locationId, name.trim().slice(0, 200)]
  );
  return { ok: true };
}
