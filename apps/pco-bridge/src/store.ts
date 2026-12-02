// Row <-> type mappers shared by the run, the views and the actions.
import { Pool, PoolClient } from "pg";
import type { BreezeEvent, EventSnapshot, PcoInstance } from "./types";

export type Db = Pool | PoolClient;

export function eventFromRow(r: any): BreezeEvent {
  return {
    instanceId: r.instance_id, seriesId: r.series_id, calendarId: r.calendar_id, name: r.name,
    startLocal: r.start_local, endLocal: r.end_local, allDay: r.all_day, locationIds: r.location_ids ?? [],
  };
}

export function instanceFromRow(r: any): PcoInstance {
  return { id: r.id, eventId: r.event_id, calendarId: r.calendar_id, name: r.name, startLocal: r.start_local, allDay: r.all_day, url: r.url };
}

export async function locationNames(db: Db): Promise<Map<string, string>> {
  const r = await db.query("SELECT location_id, name FROM breeze_locations");
  return new Map(r.rows.map((x: any) => [x.location_id, x.name]));
}

/** Named locations only, in Breeze's order; an unnamed id contributes nothing. */
export function toSnapshot(e: BreezeEvent, names: Map<string, string>): EventSnapshot {
  const location = e.locationIds.map((id) => (names.get(id) ?? "").trim()).filter(Boolean).join(", ");
  return { name: e.name, startLocal: e.startLocal, endLocal: e.endLocal, allDay: e.allDay, location };
}
