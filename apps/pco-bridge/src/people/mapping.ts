// The user's field mapping turns a Breeze person into what PCO should hold (pure).
import type { Address, BreezeField, BreezePerson, Email, Phone } from "./types";

/** valueKey/type/options come from Breeze's live profile; target from the saved field_map. */
export interface FieldMap { breezeFieldId: string; breezeName: string; target: string; valueKey: string; type: string; options: string[]; groups?: GroupRules }
export type ValueMap = Map<string, Map<string, string>>; // breezeFieldId -> Breeze option -> PCO value

/** adult = household adult (in PCO: parent/guardian with a child at home, else adult); other = other adult. */
export type Group = "child" | "adult" | "other";
/**
 * Who is a child or an adult: the first rule that fits decides. field: a key of
 * BreezePerson.fields, or name/email/phone/address. value "" means anything filled in.
 */
export interface GroupRules { rules: Array<{ field: string; value: string; group: Group }>; otherwise: Group | "leave" }

function valuesOf(p: BreezePerson, field: string): string[] {
  if (field === "name") return [`${p.firstName} ${p.lastName}`];
  if (field === "email") return p.emails.map((e) => e.address);
  if (field === "phone") return p.phones.map((x) => x.number);
  if (field === "address") return p.addresses.map((a) => [a.street, a.city, a.state, a.zip].filter(Boolean).join(", "));
  const raw = p.fields[field] ?? "";
  return [raw, ...raw.split(", ")]; // the whole value, or one of several ticked boxes
}

function ageOf(p: BreezePerson): number | null {
  const iso = isoDate((p.fields.birthdate ?? "").trim());
  if (!iso) return null;
  const today = new Date().toISOString().slice(0, 10);
  return Number(today.slice(0, 4)) - Number(iso.slice(0, 4)) - (today.slice(5) < iso.slice(5) ? 1 : 0);
}

export function groupOf(p: BreezePerson, g: GroupRules): Group | "leave" {
  const hit = g.rules.find((r) => {
    const want = r.value.trim().toLowerCase();
    if (r.field === "birthdate") {
      const age = ageOf(p);
      const under = /^under (\d+)$/.exec(want), over = /^(\d+) ?(?:\+|or older|or over)$/.exec(want);
      if (age === null) return false;
      if (want === "") return true;
      if (under) return age < Number(under[1]);
      return over ? age >= Number(over[1]) : want === String(age);
    }
    const have = valuesOf(p, r.field).map((v) => v.trim().toLowerCase());
    return want === "" ? have.some(Boolean) : have.includes(want);
  });
  return hit ? hit.group : g.otherwise;
}

export type AttrValue = string | number | boolean | null;
export interface Desired {
  attrs: Record<string, AttrValue>;
  custom: Record<string, string>;
  /** null = this kind isn't mapped, so the helper leaves PCO's alone. */
  emails: Email[] | null;
  phones: Phone[] | null;
  addresses: Address[] | null;
  warnings: string[];
}

export const TARGETS_FIXED = ["skip", "membership", "emails", "phones", "addresses"];
export const ATTR_TARGETS = ["birthdate", "anniversary", "gender", "grade", "nickname", "middle_name"];

export function validTarget(t: string): boolean {
  return TARGETS_FIXED.includes(t) || /^attr:[a-z_]+$/.test(t) && ATTR_TARGETS.includes(t.slice(5)) || /^custom:\d+$/.test(t);
}

export function defaultFieldMap(fields: BreezeField[]): FieldMap[] {
  return fields.map((f) => {
    const name = f.name.trim().toLowerCase();
    let target = "skip";
    if (f.type === "email") target = "emails";
    else if (f.type === "phone") target = "phones";
    else if (f.type === "address") target = "addresses";
    else if (f.type === "birthdate" || name === "birthdate" || name === "birthday") target = "attr:birthdate";
    else if (f.type === "grade" || name === "grade") target = "attr:grade";
    else if (name === "anniversary") target = "attr:anniversary";
    else if (name === "gender") target = "attr:gender";
    else if (name === "status" || name === "member status") target = "membership";
    return { breezeFieldId: f.id, breezeName: f.name, target, valueKey: f.valueKey, type: f.type, options: f.options };
  });
}

/** Same-named values PCO is known to accept: membership types already in use, and gender. */
export function defaultValueMap(fields: BreezeField[], pcoMemberships: string[]): ValueMap {
  const out: ValueMap = new Map();
  for (const f of fields) {
    const name = f.name.trim().toLowerCase();
    const m = new Map<string, string>();
    if (name === "status" || name === "member status")
      for (const o of f.options) { const hit = pcoMemberships.find((p) => p.toLowerCase() === o.toLowerCase()); if (hit) m.set(o, hit); }
    if (name === "gender") for (const o of f.options) if (/^(male|female)$/i.test(o)) m.set(o, o[0].toUpperCase() + o.slice(1).toLowerCase());
    if (m.size) out.set(f.id, m);
  }
  return out;
}

function isoDate(v: string): string | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v) ?? null;
  const iso = m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
  // A real calendar date only: 13/45/2020 would be refused by PCO and block the person's other changes.
  if (!iso || Number(iso.slice(0, 4)) < 1850) return null;
  const d = new Date(`${iso}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso ? iso : null;
}

function grade(v: string): number | null {
  if (/^k(indergarten)?$/i.test(v)) return 0;
  if (/^pre-?k$/i.test(v)) return -1;
  const n = parseInt(v, 10);
  return Number.isInteger(n) && n >= -1 && n <= 12 && /^\d+$/.test(v) ? n : null;
}

export function desiredFor(p: BreezePerson, maps: FieldMap[], values: ValueMap): Desired {
  const d: Desired = {
    attrs: { first_name: p.firstName, last_name: p.lastName, nickname: p.nickname || null, middle_name: p.middleName || null,
      remote_id: Number(p.breezeId), status: "active" },
    custom: {}, emails: null, phones: null, addresses: null, warnings: [],
  };
  for (const m of maps) {
    if (m.target === "skip") continue;
    if (m.target === "emails") { d.emails = p.emails; continue; }
    if (m.target === "phones") { d.phones = p.phones; continue; }
    if (m.target === "addresses") { d.addresses = p.addresses; continue; }
    if (m.groups) {
      const g = groupOf(p, m.groups);
      // household_role is written to the person's households, not the person (see households.ts).
      if (g !== "leave") { d.attrs.child = g === "child"; d.attrs.household_role = g; }
      continue;
    }
    const raw = (p.fields[m.valueKey] || p.fields[m.breezeFieldId] || "").trim().replace(/^0000-00-00$/, "");
    // A missing birthday in Breeze isn't a reason to erase one in Planning Center.
    if (raw === "" && m.target === "attr:birthdate") continue;
    let value: AttrValue = raw === "" ? null : raw;
    if (value !== null && (m.options.length || m.target === "membership")) {
      const mapped = values.get(m.breezeFieldId)?.get(raw);
      if (mapped === undefined) { d.warnings.push(`${m.breezeName} "${raw}" has no Planning Center value chosen`); continue; }
      if (mapped === "") continue; // "leave unchanged" was chosen
      value = mapped;
    }
    if (value !== null && (m.type === "date" || m.type === "birthdate" || m.target === "attr:birthdate" || m.target === "attr:anniversary")) {
      const iso = isoDate(String(value));
      if (!iso) { d.warnings.push(`${m.breezeName} "${raw}" isn't a date Planning Center can take`); continue; }
      value = iso;
    }
    if (value !== null && m.target === "attr:grade") {
      const g = grade(String(value));
      if (g === null) { d.warnings.push(`${m.breezeName} "${raw}" isn't a grade Planning Center can take`); continue; }
      value = g;
    }
    if (m.target === "membership") d.attrs.membership = value;
    else if (m.target.startsWith("attr:")) d.attrs[m.target.slice(5)] = value;
    else if (m.target.startsWith("custom:")) d.custom[m.target.slice(7)] = value === null ? "" : String(value);
  }
  return d;
}
