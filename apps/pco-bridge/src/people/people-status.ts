// What the People tab shows, from this app's own tables (no calls to Breeze or PCO).
import { Pool } from "pg";
import { getSetting } from "../settings";
import { isPeopleRunning } from "./run-people";
import type { Op } from "./diff";

export const pcoPersonUrl = (id: string) => `https://people.planningcenteronline.com/people/AC${encodeURIComponent(id)}`;

export interface PeopleStatus {
  syncing: boolean;
  running: boolean;
  lastRun: { at: string; ok: boolean; error: string; changed: number; held: number; heldAll: boolean } | null;
  counts: { breeze: number; linked: number; review: number };
  needsLook: Array<{ breezeId: string; kind: string; decided: string | null; breeze: { name: string; emails: string[]; phones: string[] };
    candidates: Array<{ pcoId: string; name: string; emails: string[]; phones: string[]; url: string }> }>;
  held: Array<{ breezeId: string; name: string; reason: string; summary: string[] }>;
  heldAll: string | null;
  recent: Array<{ at: string; name: string; what: string; from: string | null; to: string | null }>;
  errors: Array<{ breezeId: string; name: string; message: string; at: string }>;
  warnings: string[];
}

const show = (v: unknown) => (v === null || v === undefined || v === "" ? "(blank)" : typeof v === "string" ? `"${v}"` : String(v));
const entry = (v: any) => v?.address ?? v?.number ?? [v?.street, v?.city].filter(Boolean).join(", ");

export function summarise(ops: Array<Op | { kind: "create" }>): string[] {
  return ops.flatMap((op): string[] => {
    if (op.kind === "create") return ["create in Planning Center"];
    if (op.kind === "patch") return Object.entries(op.attrs).map(([k, v]) => `${k} → ${show(v)}`);
    if (op.kind === "custom") return [`custom field ${op.fieldId} → ${show(op.value)}`];
    if (op.kind === "add") return [`${op.sub} added: ${entry(op.value)}`];
    if (op.kind === "update") return [`${op.sub} updated: ${entry(op.value)}`];
    return [`${op.sub} removed`];
  });
}

export async function peopleStatus(db: Pool): Promise<PeopleStatus> {
  const snap = new Map<string, any>((await db.query("SELECT breeze_id, data FROM people_snapshot")).rows.map((r: any) => [r.breeze_id, r.data]));
  const nameOf = (id: string) => { const d = snap.get(id); return d ? `${d.firstName ?? ""} ${d.lastName ?? ""}`.trim() : `Breeze #${id}`; };
  const run = (await db.query("SELECT * FROM people_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1")).rows[0];
  const reviews = (await db.query("SELECT * FROM person_review WHERE decided IS NULL OR decided <> 'skip' ORDER BY breeze_id")).rows;
  let warnings: string[] = [];
  try { const v = JSON.parse((await getSetting(db, "people_warnings")) || "[]"); if (Array.isArray(v)) warnings = v.map(String); } catch { /* none */ }
  const heldReason = await getSetting(db, "people_held_reason");
  return {
    syncing: (await getSetting(db, "people_syncing")) === "on",
    running: isPeopleRunning(),
    lastRun: run ? { at: new Date(run.finished_at).toISOString(), ok: !!run.ok, error: run.error, changed: run.changed ?? 0, held: run.held ?? 0, heldAll: run.held_all } : null,
    counts: {
      breeze: snap.size,
      linked: (await db.query("SELECT count(*)::int n FROM person_links")).rows[0].n,
      review: reviews.filter((r: any) => !r.decided).length,
    },
    needsLook: reviews.map((r: any) => {
      const d = snap.get(r.breeze_id) ?? {};
      return {
        breezeId: r.breeze_id, kind: r.kind, decided: r.decided,
        breeze: { name: nameOf(r.breeze_id), emails: (d.emails ?? []).map((e: any) => e.address), phones: (d.phones ?? []).map((p: any) => p.number) },
        candidates: (Array.isArray(r.candidates) ? r.candidates : []).filter((c: any) => c && typeof c === "object")
          .map((c: any) => ({ pcoId: c.pcoId, name: c.name, emails: c.emails ?? [], phones: c.phones ?? [], url: pcoPersonUrl(c.pcoId) })),
      };
    }),
    held: (await db.query("SELECT * FROM people_held ORDER BY created_at, breeze_id")).rows
      .map((h: any) => ({ breezeId: h.breeze_id, name: nameOf(h.breeze_id), reason: h.reason, summary: summarise(h.ops) })),
    heldAll: heldReason || null,
    recent: (await db.query("SELECT * FROM people_changes ORDER BY id DESC LIMIT 50")).rows
      .map((c: any) => ({ at: new Date(c.at).toISOString(), name: c.name, what: c.what, from: c.from_value, to: c.to_value })),
    errors: (await db.query("SELECT * FROM people_errors ORDER BY at DESC")).rows
      .map((e: any) => ({ breezeId: e.breeze_id, name: nameOf(e.breeze_id), message: e.message, at: new Date(e.at).toISOString() })),
    warnings,
  };
}
