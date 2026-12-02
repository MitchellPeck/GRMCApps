// Test-only helpers (not a *.test file, so the runner doesn't execute it).
import { Pool } from "pg";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SCHEMA_SQL } from "./schema";
import { setSetting } from "./settings";
import type { FetchFn } from "./types";

export const TABLES = ["family_links", "people_runs", "people_errors", "people_changes", "people_held", "value_map", "field_map", "people_snapshot", "person_review", "person_links",
  "form_links", "not_same", "event_links", "downloads", "pco_signups", "pco_instances",
  "form_choices", "breeze_forms", "breeze_locations", "breeze_regs", "reg_links", "breeze_events", "runs", "calendar_map", "settings"];

export async function resetDb(pool: Pool): Promise<void> {
  await pool.query(`DROP TABLE IF EXISTS ${TABLES.join(", ")} CASCADE`);
  await pool.query(SCHEMA_SQL);
}

export async function configure(pool: Pool): Promise<void> {
  await setSetting(pool, "breeze_subdomain", "grmc");
  await setSetting(pool, "breeze_api_key", "k");
  await setSetting(pool, "pco_app_id", "a");
  await setSetting(pool, "pco_secret", "s");
}

export const fixture = (n: string) => readFileSync(join(__dirname, "..", "src", "fixtures", n), "utf8");

export function bzEvent(id: string, name: string, start: string, o: Record<string, any> = {}) {
  return { id, event_id: "S" + id, name, category_id: o.category_id ?? "0",
    start_datetime: `${start}:00`, end_datetime: o.end ?? null,
    details: { input_all_day: o.allDay ? "1" : "0", location_ids_json: o.loc ? JSON.stringify([{ id: o.loc }]) : "" } };
}

export function pcoInstance(id: string, name: string, startsAtUtc: string) {
  return { type: "EventInstance", id, attributes: { all_day_event: false, canceled: false, starts_at: startsAtUtc, name },
    relationships: { event: { data: { type: "Event", id: "E" + id } } } };
}

/** Fake network: routes by URL. Breeze events by category_id; PCO instances by calendar id. */
export interface World {
  breezeEvents: Record<string, any[]>;   // calendarId -> rows
  forms: any[];
  pco: Record<string, any[]>;            // pcoCalendarId -> instance rows
  signups: any[];
  fail?: (url: string) => number | null; // status to return instead
  seen: string[];
}

export function worldFetch(w: World): FetchFn {
  return (async (u: any) => {
    const url = String(u);
    w.seen.push(url);
    const st = w.fail?.(url);
    if (st) return new Response("x", { status: st });
    const json = (b: any) => new Response(JSON.stringify(b), { status: 200 });
    const q = new URL(url).searchParams;
    if (url.includes("breezechms.com/api/events?")) return json(w.breezeEvents[q.get("category_id")!] ?? []);
    if (url.includes("breezechms.com/api/forms/list_forms")) return json(w.forms);
    if (url.includes("/calendar/v2/event_instances")) return json({ data: w.pco[q.get("where[calendar_ids]")!] ?? [], links: {} });
    if (url.includes("/registrations/v2/signups")) return json({ data: w.signups, links: {} });
    throw new Error("unexpected url " + url);
  }) as unknown as FetchFn;
}

/** A finished, successful check that read the calendars as they are mapped now. */
export async function okRun(pool: Pool): Promise<void> {
  const { mappingKey } = await import("./run");
  await pool.query("INSERT INTO runs (finished_at, ok, mapping) VALUES (now(), true, $1)", [await mappingKey(pool)]);
}

// Invented values in the shape the probe recorded (people-breeze-family.json).
export function bzPerson(id: string, o: Record<string, any> = {}) {
  return {
    id, first_name: o.first ?? "Mary", force_first_name: o.first ?? "Mary", last_name: o.last ?? "Smith",
    nick_name: o.nick ?? "", middle_name: "", maiden_name: "", path: "x",
    details: {
      person_id: id,
      "1203833601": o.status === undefined ? { value: "1", name: "Member" } : o.status,
      "1228357757": o.emails ?? [{ address: `${id}@example.org`, is_primary: "1", allow_bulk: "1", is_private: "0", field_type: "email_primary" }],
      "335091604": o.phones ?? [
        { field_type: "phone", phone_number: "(616) 555-0101", phone_type: "mobile" },
        { field_type: "phone", phone_number: "", phone_type: "home" },
      ],
      "1211063421": o.addresses ?? [{ field_type: "street_address", street_address: "1 Main St", city: "Marietta", state: "GA", zip: "30062", is_primary: "1", is_private: "0" }],
      date: o.birth ?? "4/2/1960",
      grade: "",
      "2025072037": o.notes ?? "",
    },
    family: o.family ?? [],
  };
}

