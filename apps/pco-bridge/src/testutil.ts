// Test-only helpers (not a *.test file, so the runner doesn't execute it).
import { Pool } from "pg";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SCHEMA_SQL } from "./schema";
import { setSetting } from "./settings";
import type { FetchFn } from "./types";

export const TABLES = ["family_links", "people_runs", "people_errors", "person_photos", "people_changes", "people_held", "value_map", "field_map", "people_snapshot", "person_review", "person_links",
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
    nick_name: o.nick ?? "", middle_name: "", maiden_name: "", path: o.photo ?? "img/profiles/generic/blue.jpg",
    details: {
      person_id: id,
      "1203833601": o.status === undefined ? { value: "1", name: "Member" } : o.status,
      "1228357757": o.emails ?? [{ address: `${id}@example.org`, is_primary: "1", allow_bulk: "1", is_private: "0", field_type: "email_primary" }],
      "335091604": o.phones ?? [
        { field_type: "phone", phone_number: "(616) 555-0101", phone_type: "mobile" },
        { field_type: "phone", phone_number: "", phone_type: "home" },
      ],
      "1211063421": o.addresses ?? [{ field_type: "street_address", street_address: "1 Main St", city: "Marietta", state: "GA", zip: "30062", is_primary: "1", is_private: "0" }],
      // As Breeze really answers: "date" repeats some date field (here Date Added), not the birthday.
      "2025072117": "9/30/2026",
      date: "9/30/2026",
      birthdate: o.birth ?? "1960-04-02",
      ...(o.details ?? {}),
      grade: "",
      "2025072037": o.notes ?? "",
    },
    family: o.family ?? [],
  };
}


/** A fake Breeze + PCO People for the people run. Records every PCO write. */
export interface PeopleWorld {
  breeze: any[];                                   // raw Breeze people (bzPerson)
  pco: Map<string, any>;                           // id -> { attributes, emails[], phone_numbers[], addresses[], field_data[] }
  households: Map<string, { name: string; members: string[]; primary: string; roles?: Record<string, string> }>;
  writes: Array<{ method: string; path: string; body?: any }>;
  fail?: (method: string, path: string) => number | null;
  nextId: number;
}

export function pcoRecord(id: string, first: string, last: string, o: Record<string, any> = {}) {
  return { id, attributes: { first_name: first, last_name: last, remote_id: o.remote ?? null, status: "active", membership: o.membership ?? null, ...(o.attrs ?? {}) },
    emails: o.emails ?? [], phone_numbers: o.phones ?? [], addresses: [], field_data: [] };
}

/**
 * How PCO sets one member's household role, worked out from what it really answered
 * (fixtures/people-pco-roles.json, replayed in household-roles.test.ts). Setting one person
 * moves the other adults too. Returns the new roles, or PCO's refusal.
 */
export function placeRole(now: Record<string, string>, pid: string, role: string): Record<string, string> | string {
  const { [pid]: _, ...rest } = now;
  const all = (r: string) => Object.values(rest).every((x) => x === r);
  const move = (f: (r: string) => string) => ({ ...Object.fromEntries(Object.entries(rest).map(([k, r]) => [k, f(r)])), [pid]: role });
  if (role === "child_or_dependent" || Object.values(rest).includes("child_or_dependent"))
    return role === "adult" ? "A household cannot have both adults and parent/guardians." : move((r) => (r === "adult" ? "parent_guardian" : r));
  if (role === "adult") return move(() => "adult");
  if (!Object.keys(rest).length) return "A household cannot consist solely of parent/guardians.";
  if (all("adult")) return move(() => (role === "other_adult" ? "parent_guardian" : "other_adult"));
  return all(role) ? `A household cannot have both adults and ${role === "other_adult" ? "other adults" : "parent/guardians"}.` : move((r) => r);
}

export function newPeopleWorld(breeze: any[], pco: any[] = []): PeopleWorld {
  return { breeze, pco: new Map(pco.map((p) => [p.id, p])), households: new Map(), writes: [], nextId: 9000 };
}

export function peopleFetch(w: PeopleWorld): FetchFn {
  return (async (u: any, init: any) => {
    const url = new URL(String(u));
    const method = init?.method ?? "GET";
    const path = url.pathname;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const json = (b: any, status = 200) => new Response(status === 204 ? null : JSON.stringify(b), { status });
    const st = w.fail?.(method, path);
    if (st) return new Response(JSON.stringify({ errors: [{ title: "Nope" }] }), { status: st, headers: { "Retry-After": "0" } });
    if (url.hostname === "files.breezechms.com") {
      if (init?.headers) throw new Error("the Breeze key must not go to the photo host");
      return new Response("bytes of " + path, { headers: { "Content-Type": "image/jpeg" } });
    }
    if (url.hostname === "upload.planningcenteronline.com") {
      const f = init.body.get("file") as File;
      return json({ data: [{ type: "File", id: "us4-" + (await f.text()).split("/").pop() }] }, 201);
    }
    if (url.hostname.endsWith("breezechms.com")) {
      if (path === "/api/profile") return new Response(fixture("people-breeze-profile.json"));
      if (path === "/api/people") {
        const off = Number(url.searchParams.get("offset") ?? 0), lim = Number(url.searchParams.get("limit") ?? 500);
        return json(w.breeze.slice(off, off + lim));
      }
      const m = /^\/api\/people\/(\w+)$/.exec(path);
      if (m) return json(w.breeze.find((p) => p.id === m[1]) ?? []);
      throw new Error("unexpected Breeze url " + path);
    }
    if (method !== "GET") w.writes.push({ method, path, body });
    const id = () => String(w.nextId++);
    if (path === "/people/v2/people" && method === "GET") {
      const data: any[] = [], included: any[] = [];
      for (const p of w.pco.values()) {
        const rel: any = {};
        for (const [k, t] of [["emails", "Email"], ["phone_numbers", "PhoneNumber"], ["addresses", "Address"]] as const) {
          rel[k] = { data: p[k].map((x: any) => ({ type: t, id: x.id })) };
          for (const x of p[k]) included.push({ type: t, id: x.id, attributes: x });
        }
        rel.households = { data: [...w.households.entries()].filter(([, h]) => h.members.includes(p.id)).map(([hid]) => ({ type: "Household", id: hid })) };
        data.push({ type: "Person", id: p.id, attributes: p.attributes, relationships: rel });
      }
      return json({ data, included, links: {} });
    }
    if (path === "/people/v2/people" && method === "POST") {
      const nid = id();
      w.pco.set(nid, { id: nid, attributes: { ...body.data.attributes }, emails: [], phone_numbers: [], addresses: [], field_data: [] });
      return json({ data: { id: nid } }, 201);
    }
    let m = /^\/people\/v2\/people\/(\w+)$/.exec(path);
    if (m && method === "PATCH") { Object.assign(w.pco.get(m[1]).attributes, body.data.attributes); return json({ data: {} }); }
    m = /^\/people\/v2\/people\/(\w+)\/(emails|phone_numbers|addresses|field_data)(?:\/(\w+))?$/.exec(path);
    if (m) {
      const p = w.pco.get(m[1]);
      const list = p[m[2]];
      if (method === "GET") return json({ data: list.map((x: any) => ({ id: x.id, attributes: x, relationships: { field_definition: { data: { id: String(x.field_definition_id) } } } })), links: {} });
      if (method === "POST") { const nid = id(); list.push({ ...body.data.attributes, id: nid }); return json({ data: { id: nid } }, 201); }
      const i = list.findIndex((x: any) => x.id === m![3]);
      if (method === "PATCH") { list[i] = { ...list[i], ...body.data.attributes }; return json({ data: {} }); }
      if (method === "DELETE") { list.splice(i, 1); return json(null, 204); }
    }
    m = /^\/people\/v2\/field_data\/(\w+)$/.exec(path);
    if (m) return json({ data: {} }, method === "DELETE" ? 204 : 200);
    if (path === "/people/v2/households" && method === "GET")
      return json({ data: [...w.households].map(([hid, h]) => ({ type: "Household", id: hid, attributes: { name: h.name }, relationships: { people: { data: h.members.map((x) => ({ type: "Person", id: x })) } } })),
        included: [...w.pco.values()].map((p) => ({ type: "Person", id: p.id, attributes: p.attributes })), links: {} });
    if (path === "/people/v2/households" && method === "POST") {
      const nid = id();
      w.households.set(nid, { name: body.data.attributes.name, members: body.data.relationships.people.data.map((x: any) => x.id), primary: body.data.relationships.primary_contact.data.id });
      return json({ data: { id: nid } }, 201);
    }
    m = /^\/people\/v2\/households\/(\w+)(?:\/household_memberships(?:\/(\w+))?)?$/.exec(path);
    if (m) {
      const h = w.households.get(m[1])!;
      const roles = () => Object.fromEntries(h.members.map((pid) => [pid, h.roles?.[pid] ?? "adult"]));
      const put = (pid: string, role: string) => {
        const r = placeRole(roles(), pid, role);
        if (typeof r === "string") return json({ errors: [{ title: "Validation Error", detail: r }] }, 422);
        h.roles = r;
        if (role === "child_or_dependent" && w.pco.has(pid)) w.pco.get(pid).attributes.child = true; // as PCO does
        return null;
      };
      if (path.endsWith(m[1]) && method === "GET") return json({ data: { id: m[1], relationships: { primary_contact: { data: { id: h.primary } } } } });
      if (path.endsWith("household_memberships") && method === "GET")
        return json({ data: h.members.map((pid) => ({ id: "hm" + pid, attributes: { household_role: h.roles?.[pid] ?? "adult", person_name: `${w.pco.get(pid)?.attributes.first_name} ${w.pco.get(pid)?.attributes.last_name}` }, relationships: { person: { data: { id: pid } } } })),
          included: h.members.filter((pid) => w.pco.has(pid)).map((pid) => ({ type: "Person", id: pid, attributes: w.pco.get(pid).attributes })), links: {} });
      if (path.endsWith("household_memberships") && method === "POST") {
        const pid = body.data.relationships.person.data.id, role = body.data.attributes?.household_role;
        const no = put(pid, role ?? "adult");
        if (no) return no;
        h.members.push(pid);
        return json({ data: {} }, 201); }
      if (m[2] && method === "DELETE") { h.members = h.members.filter((pid) => "hm" + pid !== m![2]); return json(null, 204); }
      if (m[2] && method === "PATCH") return put(m[2].slice(2), body.data.attributes.household_role) ?? json({ data: {} });
      if (method === "DELETE") { w.households.delete(m[1]); return json(null, 204); }
      if (method === "PATCH") { h.primary = body.data.relationships.primary_contact.data.id; return json({ data: {} }); }
    }
    throw new Error(`unexpected PCO ${method} ${path}`);
  }) as unknown as FetchFn;
}
