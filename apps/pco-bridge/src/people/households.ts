// Breeze families -> PCO households. Only people the helper put in a household are ever
// taken out of it, so PCO-only household members are left where they are.
import { Pool } from "pg";
import type { PcoCfg } from "../pco";
import type { BreezePerson } from "./types";
import * as PCO from "./pco-people";

export interface FamilyLink { householdId: string; sentMembers: string[]; sentPrimary: string | null }
export type HouseholdOp =
  | { kind: "create"; familyId: string; name: string; memberPcoIds: string[]; primaryPcoId: string }
  | { kind: "adopt"; familyId: string; householdId: string; members: string[] }
  | { kind: "add"; familyId: string; householdId: string; pcoId: string }
  | { kind: "remove"; familyId: string; householdId: string; pcoId: string }
  | { kind: "primary"; familyId: string; householdId: string; pcoId: string };

function primaryOf(members: BreezePerson[]): BreezePerson {
  return members.find((m) => m.familyRole === "head") ?? members.find((m) => m.familyRole !== "child") ?? members[0];
}

/**
 * links: Breeze id -> PCO id. pcoHouseholdsOf: PCO person id -> household ids (only needed
 * for families not yet linked, to adopt a household the earlier import already made).
 */
export function planHouseholds(
  people: BreezePerson[], links: Map<string, string>, families: Map<string, FamilyLink>, pcoHouseholdsOf: Map<string, string[]>
): HouseholdOp[] {
  const byFamily = new Map<string, BreezePerson[]>();
  for (const p of people) if (p.familyId && links.has(p.breezeId)) byFamily.set(p.familyId, [...(byFamily.get(p.familyId) ?? []), p]);
  const ops: HouseholdOp[] = [];
  for (const familyId of [...new Set([...byFamily.keys(), ...families.keys()])].sort()) {
    const members = byFamily.get(familyId) ?? [];
    const ids = members.map((m) => links.get(m.breezeId)!);
    const link = families.get(familyId);
    if (!link) {
      if (members.length < 2) continue;
      const head = links.get(primaryOf(members).breezeId)!;
      const shared = ids.map((id) => new Set(pcoHouseholdsOf.get(id) ?? []))
        .reduce((acc, s) => new Set([...acc].filter((h) => s.has(h))));
      if (shared.size === 1) ops.push({ kind: "adopt", familyId, householdId: [...shared][0], members: ids });
      else ops.push({ kind: "create", familyId, name: `${primaryOf(members).lastName || members[0].lastName} Household`, memberPcoIds: ids, primaryPcoId: head });
      continue;
    }
    for (const id of link.sentMembers) if (!ids.includes(id)) ops.push({ kind: "remove", familyId, householdId: link.householdId, pcoId: id });
    for (const id of ids) if (!link.sentMembers.includes(id)) ops.push({ kind: "add", familyId, householdId: link.householdId, pcoId: id });
    if (members.length) {
      const head = links.get(primaryOf(members).breezeId)!;
      if (head !== link.sentPrimary) ops.push({ kind: "primary", familyId, householdId: link.householdId, pcoId: head });
    }
  }
  // Removals first, so a person moving between households is never in two at once.
  return [...ops.filter((o) => o.kind === "remove"), ...ops.filter((o) => o.kind !== "remove")];
}

/**
 * Plans household changes for this run. `protect`: PCO ids never to remove from a household
 * this run (people missing from the read, or whose change is held) — a vanished family field or
 * a short read must not empty households.
 */
export async function planHouseholdOps(db: Pool, cfg: PcoCfg, people: BreezePerson[], protect: Set<string>, deps: import("../pco").PcoDeps): Promise<HouseholdOp[]> {
  const links = new Map<string, string>((await db.query("SELECT breeze_id, pco_id FROM person_links")).rows.map((r: any) => [r.breeze_id, r.pco_id]));
  const families = await loadFamilies(db);
  const needAdopt = people.some((p) => p.familyId && !families.has(p.familyId) && links.has(p.breezeId));
  const pcoHouseholdsOf = new Map<string, string[]>();
  if (needAdopt) for (const p of await PCO.listPcoPeople(cfg, deps)) pcoHouseholdsOf.set(p.id, p.householdIds);
  return planHouseholds(people, links, families, pcoHouseholdsOf).filter((o) => !(o.kind === "remove" && protect.has(o.pcoId)));
}

async function loadFamilies(db: Pool): Promise<Map<string, FamilyLink>> {
  return new Map<string, FamilyLink>((await db.query("SELECT * FROM family_links")).rows.map((r: any) =>
    [r.breeze_family_id, { householdId: r.pco_household_id, sentMembers: r.sent_members, sentPrimary: r.sent_primary }]));
}

/**
 * Applies planned household ops, recording progress after each write. A failure stops only
 * that family (recorded as an error) — other families still sync. A rate limit stops all.
 */
export async function applyHouseholdOps(db: Pool, cfg: PcoCfg, ops: HouseholdOp[], deps: import("../pco").PcoDeps): Promise<number> {
  const families = await loadFamilies(db);
  const save = async (familyId: string, f: FamilyLink) => {
    families.set(familyId, f);
    await db.query(`INSERT INTO family_links VALUES ($1,$2,$3,$4)
      ON CONFLICT (breeze_family_id) DO UPDATE SET pco_household_id = $2, sent_members = $3, sent_primary = $4`,
      [familyId, f.householdId, JSON.stringify(f.sentMembers), f.sentPrimary]);
  };
  const failed = new Set<string>();
  let writes = 0;
  for (const op of ops) {
    if (failed.has(op.familyId)) continue;
    const f = families.get(op.familyId);
    try {
      if (op.kind === "adopt") { await save(op.familyId, { householdId: op.householdId, sentMembers: op.members, sentPrimary: null }); continue; }
      if (op.kind === "create") {
        const hid = await PCO.createHousehold(cfg, op.name, op.memberPcoIds, op.primaryPcoId, deps);
        await save(op.familyId, { householdId: hid, sentMembers: op.memberPcoIds, sentPrimary: op.primaryPcoId });
      } else if (op.kind === "add") {
        await PCO.addHouseholdMember(cfg, op.householdId, op.pcoId, deps);
        await save(op.familyId, { ...f!, sentMembers: [...f!.sentMembers, op.pcoId] });
      } else if (op.kind === "remove") {
        await PCO.removeHouseholdMember(cfg, op.householdId, op.pcoId, deps);
        await save(op.familyId, { ...f!, sentMembers: f!.sentMembers.filter((x) => x !== op.pcoId) });
      } else {
        await PCO.setHouseholdPrimary(cfg, op.householdId, op.pcoId, deps);
        await save(op.familyId, { ...f!, sentPrimary: op.pcoId });
      }
      writes++;
    } catch (e) {
      const msg = (e as Error).message;
      if (/too busy|Couldn't reach/.test(msg)) throw e;
      failed.add(op.familyId);
      await db.query(`INSERT INTO people_errors (breeze_id, message) VALUES ($1,$2)
        ON CONFLICT (breeze_id) DO UPDATE SET message = $2, at = now()`, [`family:${op.familyId}`, `Household: ${msg}`]);
    }
  }
  for (const id of new Set(ops.map((o) => o.familyId))) if (!failed.has(id)) await db.query("DELETE FROM people_errors WHERE breeze_id = $1", [`family:${id}`]);
  return writes;
}
