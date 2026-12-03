// Duplicate households in PCO: found by name and shared members, merged only when the user says so.
import { Pool } from "pg";
import { getSetting, setSetting } from "../settings";
import * as PCO from "./pco-people";
import type { PcoHousehold } from "./pco-people";
import { markRolesDue } from "./households";
import { isRateLimit, lockPeople, logChange, RunDeps, unlockPeople } from "./run-people";
import { configured } from "./membership";
import type { PcoCfg } from "../pco";

export interface Pair { keep: PcoHousehold; dup: PcoHousehold }
export interface MergeProgress { running: boolean; total: number; merged: number; problems: string[]; error: string }

let progress: MergeProgress | null = null;
export const mergeProgress = () => progress;

const nameKey = (n: string) => n.toLowerCase().replace(/\b(the|household|family)\b/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const pairKey = (a: string, b: string) => [a, b].sort().join(":");

/**
 * exact: same name with everyone already in the household being kept, or the very same people.
 * possible: same name and someone in common, or at least two people in common — these can be
 * right as they are (a child living in two homes), so they are only ever merged one by one.
 */
export function findDuplicates(all: PcoHousehold[], distinct = new Set<string>()): { exact: Pair[]; possible: Pair[] } {
  const out = { exact: [] as Pair[], possible: [] as Pair[] };
  const left = all.filter((h) => h.members.length)
    .sort((a, b) => b.members.length - a.members.length || Number(a.id) - Number(b.id)); // fullest, then oldest, is kept
  const used = new Set<string>();
  for (const list of ["exact", "possible"] as const)
    for (const [i, keep] of left.entries()) {
      if (used.has(keep.id)) continue;
      const ids = new Set(keep.members.map((m) => m.id));
      for (const dup of left.slice(i + 1)) {
        if (used.has(dup.id) || distinct.has(pairKey(keep.id, dup.id))) continue;
        const shared = dup.members.filter((m) => ids.has(m.id)).length;
        const sameName = nameKey(keep.name) !== "" && nameKey(keep.name) === nameKey(dup.name);
        const within = shared === dup.members.length;
        const exact = within && (sameName || (shared >= 2 && shared === ids.size));
        if (list === "exact" ? exact : (sameName && shared >= 1) || shared >= 2) { out[list].push({ keep, dup }); used.add(dup.id); }
      }
    }
  return out;
}

async function distinctPairs(db: Pool): Promise<string[]> {
  try { const v = JSON.parse((await getSetting(db, "people_households_distinct")) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}
export async function keepBoth(db: Pool, a: string, b: string): Promise<void> {
  await setSetting(db, "people_households_distinct", JSON.stringify([...new Set([...(await distinctPairs(db)), pairKey(a, b)])]));
}

export async function duplicatesView(db: Pool, deps: RunDeps = {}) {
  const cfg = await configured(db);
  return findDuplicates(await PCO.listHouseholds(cfg.pco, deps), new Set(await distinctPairs(db)));
}

export function validPairs(v: any): v is Array<{ keep: string; dup: string }> {
  const id = (x: unknown) => typeof x === "string" && /^\d{1,20}$/.test(x);
  if (!Array.isArray(v) || !v.length || v.length > 5000 || !v.every((p) => p && id(p.keep) && id(p.dup))) return false;
  const dups = new Set(v.map((p) => p.dup));
  return dups.size === v.length && !v.some((p) => dups.has(p.keep)); // a kept household is never also removed
}

/** Runs in the background; `done` resolves when it ends. */
export async function startMerge(db: Pool, pairs: Array<{ keep: string; dup: string }>, deps: RunDeps = {}): Promise<{ ok: boolean; error?: string; done?: Promise<void> }> {
  if ((await getSetting(db, "people_syncing")) !== "on") return { ok: false, error: "Press Start syncing first — nothing is written to Planning Center while syncing is off" };
  let cfg: Awaited<ReturnType<typeof configured>>;
  try { cfg = await configured(db); } catch (e) { return { ok: false, error: (e as Error).message }; }
  if (!lockPeople()) return { ok: false, error: "A people sync is running — try again in a few minutes" };
  const p: MergeProgress = (progress = { running: true, total: pairs.length, merged: 0, problems: [], error: "" });
  const run = async () => {
    for (const pair of pairs) {
      if ((await getSetting(db, "people_syncing")) !== "on") { p.error = "Paused"; return; }
      try { await mergeOne(db, cfg.pco, pair.keep, pair.dup, deps); p.merged++; }
      catch (e) {
        const msg = (e as Error).message;
        if (isRateLimit(msg)) throw e;
        if (!p.problems.includes(msg)) p.problems.push(msg);
      }
    }
  };
  return { ok: true, done: run().catch((e) => { p.error = (e as Error).message; }).finally(() => { p.running = false; unlockPeople(); }) };
}

/** The duplicate is deleted only once PCO shows everyone in it in the kept household. */
async function mergeOne(db: Pool, cfg: PcoCfg, keep: string, dup: string, deps: RunDeps): Promise<void> {
  const from = await PCO.householdMembers(cfg, dup, deps);
  let into = new Set((await PCO.householdMembers(cfg, keep, deps)).map((m) => m.personId));
  if (!from.some((m) => into.has(m.personId))) throw new Error("Some households have changed since — press Find duplicates again");
  const missing = from.filter((m) => !into.has(m.personId));
  for (const m of missing) await PCO.addHouseholdMember(cfg, keep, m.personId, deps, m.role);
  if (missing.length) {
    into = new Set((await PCO.householdMembers(cfg, keep, deps)).map((m) => m.personId));
    if (missing.some((m) => !into.has(m.personId))) throw new Error("Planning Center didn't add everyone to the kept household, so the duplicate was left in place");
    await markRolesDue(db, missing.map((m) => m.personId));
  }
  // Point the sync at the kept household first, so it never works on a deleted one.
  await db.query("UPDATE family_links SET pco_household_id = $1, sent_primary = NULL WHERE pco_household_id = $2", [keep, dup]);
  await PCO.deleteHousehold(cfg, dup, deps);
  await logChange(db, `household:${dup}`, "Duplicate household", "merged into another household", `${dup} (people ${from.map((m) => m.personId).join(", ")})`, keep);
}
