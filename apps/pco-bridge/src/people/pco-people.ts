// Planning Center People: read for matching, write for the sync. Attribute names were
// confirmed by the Part 2 write check (see spec "Probe findings (Part 2)").
import { PcoCfg, PcoDeps, getAll, request } from "../pco";
import type { Group } from "./mapping";
import type { Address, Email, Phone } from "./types";

export interface PcoPerson {
  id: string; firstName: string; lastName: string; remoteId: string | null; status: string; membership: string | null;
  /** PCO's current values of the attributes the sync can write (see ATTRS). */
  attrs: Record<string, string | number | boolean | null>;
  emails: Array<Email & { id: string }>; phones: Array<Phone & { id: string }>; addresses: Array<Address & { id: string }>;
  householdIds: string[];
}
export type SubKind = "emails" | "phone_numbers" | "addresses";

const ATTRS = ["first_name", "last_name", "nickname", "middle_name", "remote_id", "status", "membership", "birthdate", "anniversary", "gender", "grade", "child"];
const SUB_TYPE: Record<SubKind, string> = { emails: "Email", phone_numbers: "PhoneNumber", addresses: "Address" };
const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1).toLowerCase() : "Other");
const s = (v: unknown) => (v === null || v === undefined ? "" : String(v));

async function write(cfg: PcoCfg, method: string, url: string, body: unknown, deps: PcoDeps): Promise<any> {
  const r = await request(cfg, method, url, body, deps);
  if (r.status >= 200 && r.status < 300) return r.body;
  const title = (r.body?.errors ?? []).map((e: any) => [e.title, e.detail].filter(Boolean).join(": ")).filter(Boolean).join("; ");
  throw new Error(`Planning Center refused (${r.status})${title ? ": " + title : ""}`);
}

export async function listPcoPeople(cfg: PcoCfg, deps: PcoDeps = {}): Promise<PcoPerson[]> {
  const q = new URLSearchParams({ include: "emails,phone_numbers,addresses,households", per_page: "100" });
  const { data, included } = await getAll(cfg, `/people/v2/people?${q}`, deps);
  const inc = new Map<string, any>(included.map((x: any) => [`${x.type}:${x.id}`, x]));
  const rel = (p: any, name: string, type: string) =>
    (p.relationships?.[name]?.data ?? []).map((r: any) => inc.get(`${type}:${r.id}`)).filter(Boolean);
  return data.map((p: any) => ({
    id: s(p.id),
    firstName: s(p.attributes?.first_name),
    lastName: s(p.attributes?.last_name),
    remoteId: p.attributes?.remote_id === null || p.attributes?.remote_id === undefined || p.attributes?.remote_id === "" ? null : s(p.attributes.remote_id),
    status: s(p.attributes?.status),
    membership: p.attributes?.membership ?? null,
    attrs: Object.fromEntries(ATTRS.map((k) => [k, p.attributes?.[k] ?? null])),
    emails: rel(p, "emails", "Email").map((e: any) => ({ id: s(e.id), address: s(e.attributes?.address), primary: !!e.attributes?.primary })),
    phones: rel(p, "phone_numbers", "PhoneNumber").map((e: any) => ({
      id: s(e.id), number: s(e.attributes?.number), kind: s(e.attributes?.location).toLowerCase() || "other", primary: !!e.attributes?.primary,
    })),
    addresses: rel(p, "addresses", "Address").map((e: any) => ({
      id: s(e.id), street: s(e.attributes?.street_line_1 ?? e.attributes?.street), city: s(e.attributes?.city),
      state: s(e.attributes?.state), zip: s(e.attributes?.zip), kind: s(e.attributes?.location).toLowerCase() || "home", primary: !!e.attributes?.primary,
    })),
    householdIds: (p.relationships?.households?.data ?? []).map((h: any) => s(h.id)),
  }));
}

export async function listFieldDefinitions(cfg: PcoCfg, deps: PcoDeps = {}) {
  const { data } = await getAll(cfg, "/people/v2/field_definitions?per_page=100&include=field_options", deps);
  return data
    .filter((f: any) => !f.attributes?.deleted_at)
    .map((f: any) => ({ id: s(f.id), name: s(f.attributes?.name), dataType: s(f.attributes?.data_type), options: [] as string[] }));
}

/** PCO has no endpoint for membership types: the values already in use are offered. */
export function membershipTypes(people: Array<{ membership: string | null }>): string[] {
  return [...new Set(people.map((p) => p.membership).filter((m): m is string => !!m))].sort();
}

/** The household role belongs to a household, so it is never sent with the person. */
const ownAttrs = ({ household_role: _, ...own }: Record<string, unknown>) => own;

export async function createPerson(cfg: PcoCfg, attrs: Record<string, unknown>, deps: PcoDeps = {}): Promise<string> {
  attrs = ownAttrs(attrs);
  const b = await write(cfg, "POST", "/people/v2/people", { data: { type: "Person", attributes: attrs } }, deps);
  return s(b?.data?.id);
}

export async function patchPerson(cfg: PcoCfg, id: string, attrs: Record<string, unknown>, deps: PcoDeps = {}): Promise<void> {
  attrs = ownAttrs(attrs);
  if (!Object.keys(attrs).length) return;
  const b = await write(cfg, "PATCH", `/people/v2/people/${encodeURIComponent(id)}`, { data: { type: "Person", id, attributes: attrs } }, deps);
  // An OK reply isn't proof: the reply carries the person as saved.
  const saved = b?.data?.attributes;
  if (!saved) return;
  if (attrs.membership && "membership" in saved && s(saved.membership).toLowerCase() !== s(attrs.membership).toLowerCase())
    throw new Error(`Planning Center didn't keep "${attrs.membership}" — add it to the membership types in Planning Center first`);
  if ("birthdate" in attrs && "birthdate" in saved && s(saved.birthdate) !== s(attrs.birthdate))
    throw new Error(attrs.birthdate ? "Planning Center didn't keep the birthday" : "Planning Center didn't remove the birthday");
  if ("child" in attrs && "child" in saved && !!saved.child !== !!attrs.child)
    throw new Error(`Planning Center didn't keep ${attrs.child ? "child" : "adult"}`);
}

/** Uploads a file for use in a later write (PCO keeps it for an hour) and returns its id. */
export async function uploadFile(cfg: PcoCfg, file: File, deps: PcoDeps = {}): Promise<string> {
  const form = new FormData();
  form.append("file", file);
  const id = s((await write(cfg, "POST", "https://upload.planningcenteronline.com/v2/files", form, deps))?.data?.[0]?.id);
  if (!id) throw new Error("Planning Center didn't accept the photo");
  return id;
}

function subAttrs(kind: SubKind, v: any): Record<string, unknown> {
  if (kind === "emails") return { address: v.address, location: "Home", primary: !!v.primary };
  if (kind === "phone_numbers") return { number: v.number, location: cap(v.kind), primary: !!v.primary };
  return { street_line_1: v.street, city: v.city, state: v.state, zip: v.zip, location: cap(v.kind), primary: !!v.primary };
}

export async function addSub(cfg: PcoCfg, personId: string, kind: SubKind, v: Email | Phone | Address, deps: PcoDeps = {}): Promise<string> {
  const b = await write(cfg, "POST", `/people/v2/people/${encodeURIComponent(personId)}/${kind}`,
    { data: { type: SUB_TYPE[kind], attributes: subAttrs(kind, v) } }, deps);
  return s(b?.data?.id);
}

export async function patchSub(cfg: PcoCfg, personId: string, kind: SubKind, subId: string, v: Email | Phone | Address, deps: PcoDeps = {}): Promise<void> {
  await write(cfg, "PATCH", `/people/v2/people/${encodeURIComponent(personId)}/${kind}/${encodeURIComponent(subId)}`,
    { data: { type: SUB_TYPE[kind], id: subId, attributes: subAttrs(kind, v) } }, deps);
}

export async function deleteSub(cfg: PcoCfg, personId: string, kind: SubKind, subId: string, deps: PcoDeps = {}): Promise<void> {
  await write(cfg, "DELETE", `/people/v2/people/${encodeURIComponent(personId)}/${kind}/${encodeURIComponent(subId)}`, undefined, deps);
}

/** Sets a custom field: replaces an existing value, or adds one. */
export async function setFieldDatum(cfg: PcoCfg, personId: string, fieldDefinitionId: string, value: string, deps: PcoDeps = {}): Promise<void> {
  const { data } = await getAll(cfg, `/people/v2/people/${encodeURIComponent(personId)}/field_data?per_page=100`, deps);
  const existing = data.find((d: any) => s(d.relationships?.field_definition?.data?.id) === fieldDefinitionId);
  if (existing) {
    if (value === "") await write(cfg, "DELETE", `/people/v2/field_data/${encodeURIComponent(existing.id)}`, undefined, deps);
    else await write(cfg, "PATCH", `/people/v2/field_data/${encodeURIComponent(existing.id)}`,
      { data: { type: "FieldDatum", id: existing.id, attributes: { value } } }, deps);
  } else if (value !== "") {
    await write(cfg, "POST", `/people/v2/people/${encodeURIComponent(personId)}/field_data`,
      { data: { type: "FieldDatum", attributes: { field_definition_id: Number(fieldDefinitionId), value } } }, deps);
  }
}

const person = (id: string) => ({ type: "Person", id });

export async function createHousehold(cfg: PcoCfg, name: string, memberIds: string[], primaryId: string, deps: PcoDeps = {}): Promise<string> {
  const b = await write(cfg, "POST", "/people/v2/households", { data: { type: "Household", attributes: { name },
    relationships: { people: { data: memberIds.map(person) }, primary_contact: { data: person(primaryId) } } } }, deps);
  return s(b?.data?.id);
}

/** PCO refuses "adult" and "parent_guardian" in one household, so an adult joins as the kind it has. */
export async function addHouseholdMember(cfg: PcoCfg, householdId: string, personId: string, deps: PcoDeps = {}, role = ""): Promise<void> {
  const add = (r: string) => write(cfg, "POST", `/people/v2/households/${encodeURIComponent(householdId)}/household_memberships`,
    { data: { type: "HouseholdMembership", attributes: r ? { household_role: r } : {}, relationships: { person: { data: person(personId) } } } }, deps);
  try { await add(role); }
  catch (e) {
    if (!/both adults and parent/i.test((e as Error).message)) throw e;
    await add(role === "parent_guardian" ? "adult" : "parent_guardian");
  }
}
export async function removeHouseholdMember(cfg: PcoCfg, householdId: string, personId: string, deps: PcoDeps = {}): Promise<void> {
  const { data } = await getAll(cfg, `/people/v2/households/${encodeURIComponent(householdId)}/household_memberships?per_page=100`, deps);
  const m = data.find((x: any) => s(x.relationships?.person?.data?.id) === personId);
  if (!m) return; // already gone
  await write(cfg, "DELETE", `/people/v2/households/${encodeURIComponent(householdId)}/household_memberships/${encodeURIComponent(m.id)}`, undefined, deps);
}

export interface PcoHousehold { id: string; name: string; members: Array<{ id: string; name: string }> }
export async function listHouseholds(cfg: PcoCfg, deps: PcoDeps = {}): Promise<PcoHousehold[]> {
  const { data, included } = await getAll(cfg, "/people/v2/households?include=people&per_page=100", deps);
  const names = new Map<string, string>(included.filter((x: any) => x.type === "Person")
    .map((x: any) => [s(x.id), s(x.attributes?.name) || `${s(x.attributes?.first_name)} ${s(x.attributes?.last_name)}`.trim()]));
  const out = data.map((h: any) => ({ id: s(h.id), name: s(h.attributes?.name),
    members: (h.relationships?.people?.data ?? []).map((p: any) => ({ id: s(p.id), name: names.get(s(p.id)) ?? "" })) }));
  if (out.length && out.every((h) => !h.members.length)) throw new Error("Planning Center didn't say who is in the households");
  return out;
}

export async function householdMembers(cfg: PcoCfg, householdId: string, deps: PcoDeps = {}): Promise<Array<{ personId: string; role: string; name: string }>> {
  const { data } = await getAll(cfg, `/people/v2/households/${encodeURIComponent(householdId)}/household_memberships?per_page=100`, deps);
  return data.map((m: any) => {
    const personId = s(m.relationships?.person?.data?.id);
    if (!personId) throw new Error("Planning Center listed a household member without saying who");
    return { personId, role: s(m.attributes?.household_role), name: s(m.attributes?.person_name) };
  });
}

/** Deletes the household only; the people in it stay. */
export async function deleteHousehold(cfg: PcoCfg, householdId: string, deps: PcoDeps = {}): Promise<void> {
  await write(cfg, "DELETE", `/people/v2/households/${encodeURIComponent(householdId)}`, undefined, deps);
}

const ROLES: Record<Group, string> = { child: "child_or_dependent", adult: "parent_guardian", other: "other_adult" };

/**
 * Makes members' household roles agree with the rules; returns how many changed. Members not in
 * `groups`, or that `keep` says to keep, stay as they are.
 *
 * PCO's own limits (fixtures/people-pco-roles.json): with a child at home, adults are parents/
 * guardians or other adults; without one, they are all plain adults, or a mix of both those kinds.
 * Setting one person also moves the others, so the household is read again after each change.
 */
export async function setHouseholdRoles(cfg: PcoCfg, householdId: string, groups: Map<string, Group>, deps: PcoDeps = {}, keep: (personId: string, role: string) => boolean = () => false): Promise<number> {
  const base = `/people/v2/households/${encodeURIComponent(householdId)}/household_memberships`;
  const read = async () => {
    const { data, included } = await getAll(cfg, `${base}?include=person&per_page=100`, deps);
    const childOf = new Map<string, boolean>(included.filter((x: any) => x.type === "Person" && typeof x.attributes?.child === "boolean").map((x: any) => [s(x.id), x.attributes.child]));
    return data.map((m: any) => {
      const pid = s(m.relationships?.person?.data?.id);
      return { id: s(m.id), pid, role: s(m.attributes?.household_role), child: childOf.get(pid) };
    });
  };
  let members = await read();
  const kinds = new Map<string, Group>(members.map((m) => {
    const group = groups.get(m.pid);
    // The profile is always set before the role, so one that disagrees was changed by hand.
    const byHand = !!group && m.child !== undefined && m.child !== (group === "child");
    const now: Group = m.role === ROLES.child ? "child" : m.role === ROLES.other ? "other" : "adult";
    return [m.id, group && !byHand && !keep(m.pid, m.role) ? group : now];
  }));
  const all = [...kinds.values()];
  const plain = !all.includes("child") && !(all.includes("adult") && all.includes("other"));
  const want = (m: { id: string }) => (plain ? "adult" : ROLES[kinds.get(m.id)!]);
  const wrong = () => members.filter((m) => kinds.has(m.id) && m.role !== want(m));
  const total = wrong().length;
  let refused = new Set<string>(), problem: Error | null = null;
  for (let tries = 0; tries < members.length * 4; tries++) {
    // Children first: they decide what the adults may be.
    const left = wrong().filter((m) => !refused.has(m.id)).sort((a, b) => Number(want(b) === ROLES.child) - Number(want(a) === ROLES.child));
    if (!left.length) break;
    try {
      await write(cfg, "PATCH", `${base}/${encodeURIComponent(left[0].id)}`, { data: { type: "HouseholdMembership", id: left[0].id, attributes: { household_role: want(left[0]) } } }, deps);
      const before = JSON.stringify(members);
      members = await read();
      if (JSON.stringify(members) === before) refused.add(left[0].id); // accepted, but not kept
      else refused = new Set();
    } catch (e) {
      if (/too busy|Couldn't reach/.test((e as Error).message)) throw e;
      problem = e as Error;
      refused.add(left[0].id); // another member's change may make room for this one
    }
  }
  if (wrong().length) throw problem ?? new Error("Planning Center didn't keep the household roles");
  return total;
}

export async function householdPrimary(cfg: PcoCfg, householdId: string, deps: PcoDeps = {}): Promise<string> {
  const b = await write(cfg, "GET", `/people/v2/households/${encodeURIComponent(householdId)}`, undefined, deps);
  return s(b?.data?.relationships?.primary_contact?.data?.id);
}

export async function setHouseholdPrimary(cfg: PcoCfg, householdId: string, personId: string, deps: PcoDeps = {}): Promise<void> {
  await write(cfg, "PATCH", `/people/v2/households/${encodeURIComponent(householdId)}`,
    { data: { type: "Household", id: householdId, relationships: { primary_contact: { data: person(personId) } } } }, deps);
}

/** One person's current emails / phone numbers / addresses, in the same shape listPcoPeople gives. */
export async function listSubs(cfg: PcoCfg, personId: string, kind: SubKind, deps: PcoDeps = {}): Promise<Array<{ id: string } & Record<string, any>>> {
  const { data } = await getAll(cfg, `/people/v2/people/${encodeURIComponent(personId)}/${kind}?per_page=100`, deps);
  return data.map((e: any) => {
    const a = e.attributes ?? {};
    if (kind === "emails") return { id: s(e.id), address: s(a.address), primary: !!a.primary };
    if (kind === "phone_numbers") return { id: s(e.id), number: s(a.number), kind: s(a.location).toLowerCase() || "other", primary: !!a.primary };
    return { id: s(e.id), street: s(a.street_line_1 ?? a.street), city: s(a.city), state: s(a.state), zip: s(a.zip), kind: s(a.location).toLowerCase() || "home", primary: !!a.primary };
  });
}
