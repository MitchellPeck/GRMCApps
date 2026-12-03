// Breeze Status → PCO Membership: the mapping, and "update everyone". The regular sync only
// compares Breeze with what the helper last sent; this compares with what PCO really has.
import { Pool } from "pg";
import { getSetting, loadConfig } from "../settings";
import { listProfileFields } from "./breeze-people";
import * as PCO from "./pco-people";
import { desiredFor } from "./mapping";
import { applyOk, norm, SentState } from "./diff";
import { isRateLimit, loadMaps, logChange, lockPeople, RunDeps, saveSent, unlockPeople } from "./run-people";
import type { BreezeField, BreezePerson } from "./types";
import type { PcoCfg } from "../pco";

export interface MembershipRow { breezeValue: string; pcoValue: string }
export interface MembershipView { options: Array<{ value: string; count: number; pco: string }>; choices: string[] }
export interface Progress {
  running: boolean; total: number; checked: number;
  updated: number; already: number;
  unmapped: number; // their status has no PCO value chosen
  missing: number;  // linked, but PCO no longer has that person
  problems: string[]; error: string;
}

let progress: Progress | null = null;
export const membershipProgress = (): Progress | null => progress;

const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;

async function statusField(db: Pool, fields: BreezeField[]): Promise<BreezeField> {
  const saved = new Set<string>((await db.query("SELECT breeze_field_id FROM field_map WHERE target = 'membership'")).rows.map((r: any) => r.breeze_field_id));
  const f = fields.find((x) => saved.has(x.id)) ?? fields.find((x) => /^(member )?status$/i.test(x.name.trim()));
  if (!f) throw new Error("Breeze has no Status field — choose one for Membership under Field mapping");
  return f;
}

async function configured(db: Pool) {
  const cfg = await loadConfig(db);
  if (!cfg.breeze || !cfg.pco) throw new Error("Breeze or Planning Center isn't set up");
  return { breeze: cfg.breeze, pco: cfg.pco };
}

export async function membershipView(db: Pool, deps: RunDeps = {}): Promise<MembershipView> {
  const cfg = await configured(db);
  const field = await statusField(db, await listProfileFields(cfg.breeze, deps));
  const choices = PCO.membershipTypes(await PCO.listPcoPeople(cfg.pco, deps));
  const saved = new Map<string, string>((await db.query("SELECT breeze_value, pco_value FROM value_map WHERE breeze_field_id = $1", [field.id])).rows
    .map((r: any) => [r.breeze_value, r.pco_value]));
  const counts = new Map<string, number>();
  for (const r of (await db.query("SELECT data FROM people_snapshot")).rows) {
    const v = (r.data.fields?.[field.valueKey] ?? "").trim();
    if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  // People can still hold an option that was since removed from Breeze's list.
  const values = [...new Set([...field.options, ...counts.keys()])];
  return {
    options: values.map((value) => ({ value, count: counts.get(value) ?? 0,
      pco: saved.get(value) ?? choices.find((c) => c.toLowerCase() === value.toLowerCase()) ?? "" })),
    choices,
  };
}

/** A blank value is kept as "leave Planning Center unchanged". */
export async function saveMembership(db: Pool, rows: MembershipRow[], deps: RunDeps = {}): Promise<void> {
  const cfg = await configured(db);
  const field = await statusField(db, await listProfileFields(cfg.breeze, deps));
  await db.query("INSERT INTO field_map VALUES ($1,$2,'membership') ON CONFLICT (breeze_field_id) DO UPDATE SET target = 'membership'", [field.id, field.name]);
  for (const r of rows)
    await db.query("INSERT INTO value_map VALUES ($1,$2,$3) ON CONFLICT (breeze_field_id, breeze_value) DO UPDATE SET pco_value = $3",
      [field.id, r.breezeValue, r.pcoValue.trim()]);
}

/**
 * Sets the mapped membership on every linked person whose PCO membership differs. Runs in the
 * background (it takes minutes); `done` resolves when it ends. Pressing the button is the OK, so
 * the many-people hold doesn't apply — nothing but membership is written.
 */
export async function startMembershipUpdate(db: Pool, deps: RunDeps = {}): Promise<{ ok: boolean; error?: string; done?: Promise<void> }> {
  if ((await getSetting(db, "people_syncing")) !== "on") return { ok: false, error: "Press Start syncing first — nothing is written to Planning Center while syncing is off" };
  let cfg: Awaited<ReturnType<typeof configured>>;
  try { cfg = await configured(db); } catch (e) { return { ok: false, error: (e as Error).message }; }
  if (!lockPeople()) return { ok: false, error: "A people sync is running — try again in a few minutes" };
  const p: Progress = { running: true, total: 0, checked: 0, updated: 0, already: 0, unmapped: 0, missing: 0, problems: [], error: "" };
  progress = p;
  const done = update(db, cfg, p, deps)
    .catch((e) => { p.error = (e as Error).message; })
    .finally(() => { p.running = false; unlockPeople(); });
  return { ok: true, done };
}

async function update(db: Pool, cfg: { breeze: any; pco: PcoCfg }, p: Progress, deps: RunDeps): Promise<void> {
  const fields = await listProfileFields(cfg.breeze, deps);
  const pco = new Map((await PCO.listPcoPeople(cfg.pco, deps)).map((x) => [x.id, x]));
  const { maps, values } = await loadMaps(db, fields, PCO.membershipTypes([...pco.values()]));
  const rows: Array<{ breeze_id: string; pco_id: string; sent: SentState; data: BreezePerson }> =
    (await db.query("SELECT l.breeze_id, l.pco_id, l.sent, s.data FROM person_links l JOIN people_snapshot s USING (breeze_id) ORDER BY l.breeze_id")).rows;
  p.total = rows.length;
  const problems = new Map<string, number>();
  for (const r of rows) {
    if ((await getSetting(db, "people_syncing")) !== "on") { p.error = "Paused"; return; }
    p.checked++;
    const want = desiredFor(r.data, maps, values).attrs;
    if (!("membership" in want)) { p.unmapped++; continue; }
    const now = pco.get(r.pco_id);
    if (!now) { p.missing++; continue; }
    const attrs = { membership: want.membership };
    const differs = norm(now.membership) !== norm(want.membership);
    if (differs) {
      try { await PCO.patchPerson(cfg.pco, r.pco_id, attrs, deps); }
      catch (e) {
        const msg = (e as Error).message;
        if (isRateLimit(msg)) throw e;
        problems.set(msg, (problems.get(msg) ?? 0) + 1);
        p.problems = [...problems].map(([m, n]) => `${m} (${people(n)})`);
        continue;
      }
      await logChange(db, r.breeze_id, `${r.data.firstName} ${r.data.lastName}`.trim(), "membership", now.membership, want.membership ?? "(blank)");
      p.updated++;
    } else p.already++;
    if (differs || norm(r.sent.attrs.membership) !== norm(want.membership)) await saveSent(db, r.breeze_id, applyOk(r.sent, { kind: "patch", attrs }));
  }
}
