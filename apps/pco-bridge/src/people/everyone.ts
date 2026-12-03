// "Update everyone": sets one thing (membership, birthday, or child/adult) on every linked
// person. The regular sync only compares Breeze with what the helper last sent; this compares
// with what PCO really has, so it also repairs people the helper got wrong.
import { Pool } from "pg";
import { getSetting } from "../settings";
import { listProfileFields } from "./breeze-people";
import * as PCO from "./pco-people";
import { AttrValue, Desired, desiredFor, Group } from "./mapping";
import { applyOk, norm, SentState } from "./diff";
import { groupRules, isRateLimit, loadMaps, lockPeople, logChange, RunDeps, saveSent, unlockPeople } from "./run-people";
import { configured } from "./membership";
import type { BreezePerson } from "./types";
import type { PcoCfg } from "../pco";

export const KINDS = ["membership", "birthdate", "child"] as const;
export type Kind = (typeof KINDS)[number];
export interface Progress {
  running: boolean; total: number; checked: number;
  updated: number; already: number;
  unmapped: number; // nothing to set for them
  missing: number;  // linked, but PCO no longer has that person
  roles: number;    // household roles corrected (child only)
  problems: string[]; error: string;
}

const progress: Partial<Record<Kind, Progress>> = {};
export const updateProgress = () => progress;

const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;

/** A read made by an older version of this app lacks what these updates need. */
async function readIsCurrent(db: Pool): Promise<boolean> {
  const r = (await db.query("SELECT count(*)::int n, count(*) FILTER (WHERE data->'fields' ? 'family_role')::int ok FROM people_snapshot")).rows[0];
  return r.n > 0 && r.n === r.ok;
}

/**
 * Runs in the background (it takes minutes); `done` resolves when it ends. Pressing the button
 * is the OK, so the many-people hold doesn't apply — only this one thing is written.
 */
export async function startUpdate(db: Pool, kind: Kind, deps: RunDeps = {}): Promise<{ ok: boolean; error?: string; done?: Promise<void> }> {
  const no = (error: string) => ({ ok: false, error });
  if ((await getSetting(db, "people_syncing")) !== "on") return no("Press Start syncing first — nothing is written to Planning Center while syncing is off");
  if (kind !== "membership" && !(await readIsCurrent(db))) return no("Press Sync now first");
  if (kind === "child" && !(await groupRules(db))) return no("Save the rules first");
  let cfg: Awaited<ReturnType<typeof configured>>;
  try {
    cfg = await configured(db);
    if (kind === "birthdate") {
      await mapBirthday(db, cfg.breeze, deps);
      if (!(await birthdayView(db, deps)).count) return no("Breeze gave no birthdays, so nothing was changed");
    }
  } catch (e) { return no((e as Error).message); }
  if (!lockPeople()) return no("A people sync is running — try again in a few minutes");
  const p: Progress = { running: true, total: 0, checked: 0, updated: 0, already: 0, unmapped: 0, missing: 0, roles: 0, problems: [], error: "" };
  progress[kind] = p;
  const done = update(db, cfg, kind, p, deps)
    .catch((e) => { p.error = (e as Error).message; })
    .finally(() => { p.running = false; unlockPeople(); });
  return { ok: true, done };
}

/** Breeze's birthday field goes to PCO's birthdate, unless another field was chosen for it. */
async function mapBirthday(db: Pool, breeze: any, deps: RunDeps): Promise<void> {
  if ((await db.query("SELECT 1 FROM field_map WHERE target = 'attr:birthdate'")).rows.length) return;
  const f = (await listProfileFields(breeze, deps)).find((x) => x.type === "birthdate");
  if (!f) throw new Error("Choose a Breeze field for Birthdate under Field mapping");
  await db.query("INSERT INTO field_map VALUES ($1,$2,'attr:birthdate') ON CONFLICT (breeze_field_id) DO UPDATE SET target = 'attr:birthdate'", [f.id, f.name]);
}

/** How many people have a birthday in the last read, with a few to check by eye. */
export async function birthdayView(db: Pool, deps: RunDeps = {}): Promise<{ count: number; total: number; examples: Array<{ name: string; birthday: string }> }> {
  const cfg = await configured(db);
  const { maps, values } = await loadMaps(db, await listProfileFields(cfg.breeze, deps), []);
  const rows: BreezePerson[] = (await db.query("SELECT data FROM people_snapshot ORDER BY data->>'lastName', data->>'firstName'")).rows.map((r: any) => r.data);
  const withB = rows.map((p) => ({ name: `${p.firstName} ${p.lastName}`.trim(), birthday: desiredFor(p, maps, values).attrs.birthdate }))
    .filter((x): x is { name: string; birthday: string } => !!x.birthday);
  return { count: withB.length, total: rows.length, examples: withB.slice(0, 5) };
}

/**
 * The helper once wrote another date as the birthday. For people with no birthday in Breeze,
 * that wrong value is replaced by what PCO had before (from the change log), if it is still there.
 */
async function birthdaysBefore(db: Pool): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (const r of (await db.query("SELECT breeze_id, what, from_value FROM people_changes WHERE what IN ('birthdate', 'created in Planning Center') ORDER BY id")).rows)
    if (!out.has(r.breeze_id)) out.set(r.breeze_id, r.what === "birthdate" ? r.from_value : null);
  return out;
}

async function update(db: Pool, cfg: { breeze: any; pco: PcoCfg }, kind: Kind, p: Progress, deps: RunDeps): Promise<void> {
  const fields = await listProfileFields(cfg.breeze, deps);
  const pco = new Map((await PCO.listPcoPeople(cfg.pco, deps)).map((x) => [x.id, x]));
  const { maps, values } = await loadMaps(db, fields, PCO.membershipTypes([...pco.values()]));
  const before = kind === "birthdate" ? await birthdaysBefore(db) : new Map<string, string | null>();
  const rows: Array<{ breeze_id: string; pco_id: string; sent: SentState; data: BreezePerson }> =
    (await db.query("SELECT l.breeze_id, l.pco_id, l.sent, s.data FROM person_links l JOIN people_snapshot s USING (breeze_id) ORDER BY l.breeze_id")).rows;
  p.total = rows.length;
  const problems = new Map<string, number>();
  const problem = (e: unknown) => {
    const msg = (e as Error).message;
    if (isRateLimit(msg)) throw e;
    problems.set(msg, (problems.get(msg) ?? 0) + 1);
    p.problems = [...problems].map(([m, n]) => `${m} (${people(n)})`);
  };
  const paused = async () => { if ((await getSetting(db, "people_syncing")) === "on") return false; p.error = "Paused"; return true; };
  const grouped = new Map<string, { group: Group; breezeId: string; sent: SentState }>();
  for (const r of rows) {
    if (await paused()) return;
    p.checked++;
    const now = pco.get(r.pco_id);
    const want: Desired["attrs"] = desiredFor(r.data, maps, values).attrs;
    let value: AttrValue | undefined = want[kind];
    if (kind === "birthdate" && value === undefined && now && before.has(r.breeze_id) &&
        now.attrs.birthdate && norm(now.attrs.birthdate) === norm(r.sent.attrs.birthdate)) value = before.get(r.breeze_id)!;
    if (value === undefined) { p.unmapped++; continue; }
    if (!now) { p.missing++; continue; }
    const attrs = { [kind]: value };
    const had = kind === "membership" ? now.membership : now.attrs[kind];
    const differs = norm(had) !== norm(value) && !(kind === "child" && !had && !value);
    if (differs) {
      try { await PCO.patchPerson(cfg.pco, r.pco_id, attrs, deps); }
      catch (e) { problem(e); continue; }
      await logChange(db, r.breeze_id, `${r.data.firstName} ${r.data.lastName}`.trim(), kind, had, value ?? "(blank)");
      p.updated++;
    } else p.already++;
    const sent = applyOk(r.sent, { kind: "patch", attrs });
    if (differs || norm(r.sent.attrs[kind]) !== norm(value)) await saveSent(db, r.breeze_id, sent);
    if (kind === "child") grouped.set(r.pco_id, { group: want.household_role as Group, breezeId: r.breeze_id, sent });
  }
  // Each household keeps its own role for a member. Only roles that went in count as sent, so
  // the regular sync tries the others again.
  const groups = new Map([...grouped].map(([id, g]) => [id, g.group]));
  const failed = new Set<string>();
  for (const h of new Set([...groups.keys()].flatMap((id) => pco.get(id)!.householdIds))) {
    if (await paused()) return;
    try { p.roles += await PCO.setHouseholdRoles(cfg.pco, h, groups, deps); } catch (e) { failed.add(h); problem(e); }
  }
  for (const [id, g] of grouped)
    if (g.sent.attrs.household_role !== g.group && !pco.get(id)!.householdIds.some((h) => failed.has(h)))
      await saveSent(db, g.breezeId, applyOk(g.sent, { kind: "patch", attrs: { household_role: g.group } }));
}
