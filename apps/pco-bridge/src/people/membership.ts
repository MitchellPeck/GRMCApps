// Breeze Status → PCO Membership: the choices on the page.
import { Pool } from "pg";
import { loadConfig } from "../settings";
import { listProfileFields } from "./breeze-people";
import * as PCO from "./pco-people";
import type { RunDeps } from "./run-people";
import type { BreezeField } from "./types";

export interface MembershipRow { breezeValue: string; pcoValue: string }
export interface MembershipView { options: Array<{ value: string; count: number; pco: string }>; choices: string[] }
async function statusField(db: Pool, fields: BreezeField[]): Promise<BreezeField> {
  const saved = new Set<string>((await db.query("SELECT breeze_field_id FROM field_map WHERE target = 'membership'")).rows.map((r: any) => r.breeze_field_id));
  const f = fields.find((x) => saved.has(x.id)) ?? fields.find((x) => /^(member )?status$/i.test(x.name.trim()));
  if (!f) throw new Error("Breeze has no Status field — choose one for Membership under Field mapping");
  return f;
}

export async function configured(db: Pool) {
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
