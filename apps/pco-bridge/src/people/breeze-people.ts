// Read-only Breeze people reader. All pages or nothing: a partial read must never look
// like people were archived.
import type { FetchFn } from "../types";
import { BreezeCfg, get } from "../breeze";
import type { Address, BreezeField, BreezePerson, Email, Phone } from "./types";

export interface BreezeDeps { fetchFn?: FetchFn; sleep?: (ms: number) => Promise<void> }

const PAGE = 500;
// Breeze allows about 20 requests a minute.
export const BREEZE_GAP_MS = 3500;

const yes = (v: unknown) => String(v ?? "") === "1";
const str = (v: unknown) => (v === null || v === undefined ? "" : String(v)).trim();

function role(name: string): BreezePerson["familyRole"] {
  if (/head/i.test(name)) return "head";
  if (/spouse|wife|husband/i.test(name)) return "spouse";
  if (/child|son|daughter/i.test(name)) return "child";
  return "other";
}

/** The path of an uploaded photo, or null for Breeze's generic placeholders. */
export function photoPath(v: unknown): string | null {
  const p = str(v);
  return /^img\/profiles\/(?!generic\/)[\w./-]+$/.test(p) && !p.includes("..") ? p : null;
}

export function parsePerson(raw: any): BreezePerson {
  if (!raw || raw.id === undefined || raw.id === null || raw.id === "") throw new Error("Breeze returned a person without an id");
  const id = String(raw.id);
  const details = raw.details && typeof raw.details === "object" ? raw.details : {};
  const fields: Record<string, string> = {};
  const emails: Email[] = [];
  const phones: Phone[] = [];
  const addresses: Address[] = [];
  for (const [key, v] of Object.entries<any>(details)) {
    if (key === "person_id") continue;
    if (Array.isArray(v)) {
      // Contact lists are recognised by their entries' shape.
      for (const e of v) {
        if (e && "address" in e && str(e.address)) emails.push({ address: str(e.address), primary: yes(e.is_primary) });
        else if (e && "phone_number" in e && str(e.phone_number))
          phones.push({ number: str(e.phone_number), kind: str(e.phone_type) || "other", primary: false });
        else if (e && typeof e === "object" && "name" in e) fields[key] = [fields[key], str(e.name)].filter(Boolean).join(", "); // ticked boxes
        else if (e && "street_address" in e && (str(e.street_address) || str(e.city) || str(e.zip)))
          addresses.push({ street: str(e.street_address), city: str(e.city), state: str(e.state), zip: str(e.zip), kind: "home", primary: yes(e.is_primary) });
      }
    } else if (v && typeof v === "object") {
      const many = "name" in v || "value" in v ? null : Object.values<any>(v).map((x) => str(x?.name)).filter(Boolean);
      fields[key] = many ? many.join(", ") : str(v.name ?? v.value);
    } else {
      fields[key] = str(v);
    }
  }
  // Breeze phones carry no primary flag: the first one listed is treated as primary.
  if (phones.length) phones[0].primary = true;
  if (emails.length && !emails.some((e) => e.primary)) emails[0].primary = true;
  if (addresses.length && !addresses.some((a) => a.primary)) addresses[0].primary = true;

  const fam: any[] = Array.isArray(raw.family) ? raw.family : [];
  const mine = fam.find((f) => String(f?.person_id) === id);
  fields.family_role = mine ? str(mine.role_name) : "";
  const familyId = fam.length ? str(fam[0]?.family_id) || null : null;
  return {
    breezeId: id,
    firstName: str(raw.first_name),
    lastName: str(raw.last_name),
    nickname: str(raw.nick_name),
    middleName: str(raw.middle_name),
    familyId,
    familyRole: familyId ? (mine ? role(str(mine.role_name)) : "other") : null,
    fields, emails, phones, addresses,
    photo: photoPath(raw.path),
  };
}

function asArray(v: any): any[] {
  if (!Array.isArray(v)) throw new Error("Breeze returned an unexpected reply");
  return v;
}

export async function listPeople(cfg: BreezeCfg, deps: BreezeDeps = {}): Promise<BreezePerson[]> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const out: BreezePerson[] = [];
  for (let offset = 0; ; offset += PAGE) {
    if (offset > 0) await sleep(BREEZE_GAP_MS);
    const page = asArray(await get(cfg, `/api/people?details=1&limit=${PAGE}&offset=${offset}`, deps.fetchFn ?? fetch));
    out.push(...page.map(parsePerson));
    if (page.length < PAGE) break;
    if (offset > 200_000) throw new Error("Breeze kept returning pages; stopping to be safe");
  }
  return out;
}

export async function getPerson(cfg: BreezeCfg, breezeId: string, deps: BreezeDeps = {}): Promise<BreezePerson | null> {
  const v = await get(cfg, `/api/people/${encodeURIComponent(breezeId)}?details=1`, deps.fetchFn ?? fetch);
  if (!v || Array.isArray(v) || !v.id) return null;
  return parsePerson(v);
}

export async function listProfileFields(cfg: BreezeCfg, deps: BreezeDeps = {}): Promise<BreezeField[]> {
  const sections = asArray(await get(cfg, "/api/profile", deps.fetchFn ?? fetch));
  const out: BreezeField[] = [];
  for (const s of sections)
    for (const f of Array.isArray(s?.fields) ? s.fields : []) {
      const type = str(f.field_type);
      const id = str(f.field_id);
      out.push({
        id, name: str(f.name), type,
        options: (Array.isArray(f.options) ? f.options : []).map((o: any) => str(o?.name)).filter(Boolean),
        // Breeze also repeats values under their field type ("date", "single_line"); "date" is
        // whichever date field came last, never the birthday.
        valueKey: type === "birthdate" ? "birthdate" : type === "grade" ? "grade" : id,
      });
    }
  return out;
}
