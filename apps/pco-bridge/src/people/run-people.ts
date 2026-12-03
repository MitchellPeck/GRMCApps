// The people run: read all of Breeze, link, plan, hold what the safety stop flags, write
// the rest. Nothing is written to PCO until people_syncing = "on".
import { Pool } from "pg";
import type { FetchFn } from "../types";
import { getSetting, loadConfig, setSetting } from "../settings";
import { listPeople, listProfileFields, getPerson } from "./breeze-people";
import * as PCO from "./pco-people";
import type { PcoCfg } from "../pco";
import { defaultFieldMap, defaultValueMap, desiredFor, groupOf, Desired, FieldMap, GroupRules, ValueMap } from "./mapping";
import { diff, sentAtLink, applyOk, Op, SentState, emailKey, phoneKey, addressKey } from "./diff";
import { matchPeople } from "./match-people";
import { flagReason, holdWholeRun, Planned } from "./safety";
import type { BreezeField, BreezePerson } from "./types";
import { planHouseholdOps, applyHouseholdOps, applyRoles, markRolesDue, HouseholdOp } from "./households";

export interface RunDeps { fetchFn?: FetchFn; sleep?: (ms: number) => Promise<void> }
export interface PeopleRunResult { ok: boolean; error: string; changed: number; held: number; heldAll: boolean }

const SHRINK = 0.9;
const SHRINK_MIN = 20;
let running = false;
export const isPeopleRunning = () => running;
/** For other writers to PCO people: takes the same lock as a sync. */
export const lockPeople = (): boolean => (running ? false : (running = true));
export const unlockPeople = () => { running = false; };

const fullName = (p: { firstName: string; lastName: string }) => `${p.firstName} ${p.lastName}`.trim();

// ── mapping ────────────────────────────────────────────────────────────────
export async function loadMaps(db: Pool, fields: BreezeField[], pcoMemberships: string[]): Promise<{ maps: FieldMap[]; values: ValueMap }> {
  // Any Breeze field without a saved choice gets the default (never a custom field), and
  // its default values, so saving one field early doesn't turn the others off.
  const have = new Set<string>((await db.query("SELECT breeze_field_id FROM field_map")).rows.map((r: any) => r.breeze_field_id));
  const fresh = fields.filter((f) => !have.has(f.id));
  for (const m of defaultFieldMap(fresh))
    await db.query("INSERT INTO field_map VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [m.breezeFieldId, m.breezeName, m.target]);
  // Values are seeded on their own: a field saved before the first sync still needs them.
  const valued = new Set<string>((await db.query("SELECT DISTINCT breeze_field_id FROM value_map")).rows.map((r: any) => r.breeze_field_id));
  for (const [fid, vm] of defaultValueMap(fields.filter((f) => !valued.has(f.id)), pcoMemberships))
    for (const [bv, pv] of vm) await db.query("INSERT INTO value_map VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [fid, bv, pv]);
  const saved = new Map<string, string>((await db.query("SELECT breeze_field_id, target FROM field_map")).rows.map((r: any) => [r.breeze_field_id, r.target]));
  const maps = fields.map((f) => ({ breezeFieldId: f.id, breezeName: f.name, target: saved.get(f.id) ?? "skip", valueKey: f.valueKey, type: f.type, options: f.options } as FieldMap));
  const groups = await groupRules(db);
  if (groups) maps.push({ breezeFieldId: "groups", breezeName: "Adults and children", target: "groups", valueKey: "", type: "", options: [], groups });
  const values: ValueMap = new Map();
  for (const r of (await db.query("SELECT * FROM value_map")).rows) {
    if (!values.has(r.breeze_field_id)) values.set(r.breeze_field_id, new Map());
    values.get(r.breeze_field_id)!.set(r.breeze_value, r.pco_value);
  }
  return { maps, values };
}

/** The saved child/adult rules; null until someone saves them (then PCO's own value is left alone). */
export async function groupRules(db: Pool): Promise<GroupRules | null> {
  try { return JSON.parse((await getSetting(db, "people_groups")) || "null"); } catch { return null; }
}

async function skipStatuses(db: Pool): Promise<Set<string>> {
  try { const v = JSON.parse((await getSetting(db, "people_skip_statuses")) || "[]"); return new Set(Array.isArray(v) ? v.map(String) : []); }
  catch { return new Set(); }
}

const intSetting = async (db: Pool, key: string, dflt: number) => {
  const n = parseInt(await getSetting(db, key), 10);
  return Number.isInteger(n) && n > 0 ? n : dflt;
};

// ── writing one person ─────────────────────────────────────────────────────
export async function logChange(db: Pool, breezeId: string, name: string, what: string, from: unknown, to: unknown) {
  // Readable text for the page: an email/phone/address shows as itself, not as JSON.
  const t = (v: any): string | null => {
    if (v === null || v === undefined) return null;
    if (typeof v !== "object") return String(v);
    return v.address ?? v.number ?? ([v.street, v.city, v.state, v.zip].filter(Boolean).join(", ") || JSON.stringify(v));
  };
  await db.query("INSERT INTO people_changes (breeze_id, name, what, from_value, to_value) VALUES ($1,$2,$3,$4,$5)", [breezeId, name, what, t(from), t(to)]);
}

export async function saveSent(db: Pool, breezeId: string, sent: SentState) {
  await db.query("UPDATE person_links SET sent = $2 WHERE breeze_id = $1", [breezeId, JSON.stringify(sent)]);
}

const SUB_KEY: Record<string, (e: any) => string> = { emails: (e) => emailKey(e.address), phone_numbers: (e) => phoneKey(e.number), addresses: addressKey };
export const isRateLimit = (msg: string) => /too busy|Couldn't reach/.test(msg);

/**
 * Applies ops in order, saving `sent` after each success so an interrupted run resumes cleanly.
 * A refused attribute doesn't block the person's other changes: a refused PATCH is retried one
 * attribute at a time, and what still fails is reported. Before adding an email/phone/address,
 * PCO's own copy (same address/number) is adopted instead of adding a duplicate.
 */
async function applyOps(db: Pool, cfg: PcoCfg, breezeId: string, pcoId: string, name: string, sent: SentState, ops: Op[], deps: RunDeps): Promise<SentState> {
  const problems: string[] = [];
  const current = new Map<string, Array<Record<string, any>>>();
  for (const op of ops) {
    let newId: string | undefined;
    if (op.kind === "patch") {
      let done: Record<string, unknown> = op.attrs;
      try { await PCO.patchPerson(cfg, pcoId, op.attrs, deps); }
      catch (e) {
        if (isRateLimit((e as Error).message) || Object.keys(op.attrs).length === 1) {
          if (isRateLimit((e as Error).message)) throw e;
          problems.push(`${Object.keys(op.attrs)[0]}: ${(e as Error).message}`);
          continue;
        }
        done = {};
        for (const [k, v] of Object.entries(op.attrs)) {
          try { await PCO.patchPerson(cfg, pcoId, { [k]: v }, deps); done[k] = v; }
          catch (e2) { if (isRateLimit((e2 as Error).message)) throw e2; problems.push(`${k}: ${(e2 as Error).message}`); }
        }
      }
      for (const [k, v] of Object.entries(done)) await logChange(db, breezeId, name, k, sent.attrs[k], v);
      if ("household_role" in done) await markRolesDue(db, [pcoId]); // set with the households
      sent = applyOk(sent, { kind: "patch", attrs: done as Record<string, any> });
      await saveSent(db, breezeId, sent);
      continue;
    }
    try {
      if (op.kind === "custom") {
        await PCO.setFieldDatum(cfg, pcoId, op.fieldId, op.value, deps);
        await logChange(db, breezeId, name, `custom field ${op.fieldId}`, sent.custom[op.fieldId], op.value);
      } else if (op.kind === "add") {
        if (!current.has(op.sub)) current.set(op.sub, await PCO.listSubs(cfg, pcoId, op.sub, deps));
        const key = SUB_KEY[op.sub];
        const owned = new Set(((sent as any)[op.sub === "phone_numbers" ? "phones" : op.sub] as any[]).map((x) => x.id));
        const existing = current.get(op.sub)!.find((x) => !owned.has(x.id) && key(x) === key(op.value));
        if (existing) {
          newId = String(existing.id);
          if (existing.primary !== (op.value as any).primary || (existing.kind !== undefined && existing.kind !== (op.value as any).kind))
            await PCO.patchSub(cfg, pcoId, op.sub, newId, op.value, deps);
          await logChange(db, breezeId, name, `${op.sub} matched`, null, op.value);
        } else {
          newId = await PCO.addSub(cfg, pcoId, op.sub, op.value, deps);
          await logChange(db, breezeId, name, `${op.sub} added`, null, op.value);
        }
      } else if (op.kind === "update") {
        await PCO.patchSub(cfg, pcoId, op.sub, op.id, op.value, deps);
        await logChange(db, breezeId, name, `${op.sub} updated`, null, op.value);
      } else {
        await PCO.deleteSub(cfg, pcoId, op.sub, op.id, deps);
        await logChange(db, breezeId, name, `${op.sub} removed`, op.id, null);
      }
    } catch (e) {
      if (isRateLimit((e as Error).message)) throw e;
      problems.push(`${op.kind === "custom" ? "custom field " + op.fieldId : op.sub}: ${(e as Error).message}`);
      continue;
    }
    sent = applyOk(sent, op, newId);
    await saveSent(db, breezeId, sent);
  }
  if (problems.length)
    await db.query(`INSERT INTO people_errors (breeze_id, message) VALUES ($1,$2)
      ON CONFLICT (breeze_id) DO UPDATE SET message = $2, at = now()`, [breezeId, problems.join("; ")]);
  else await db.query("DELETE FROM people_errors WHERE breeze_id = $1", [breezeId]);
  return sent;
}

/** Creates the PCO person, links it at once (so a crash can't create it twice), then adds the rest. */
async function createOne(db: Pool, cfg: PcoCfg, b: BreezePerson, want: Desired, deps: RunDeps): Promise<void> {
  const attrs = Object.fromEntries(Object.entries(want.attrs).filter(([, v]) => v !== null));
  const pcoId = await PCO.createPerson(cfg, attrs, deps);
  const sent: SentState = { attrs, custom: {}, emails: [], phones: [], addresses: [] };
  await db.query("INSERT INTO person_links (breeze_id, pco_id, sent) VALUES ($1,$2,$3)", [b.breezeId, pcoId, JSON.stringify(sent)]);
  await db.query("DELETE FROM person_review WHERE breeze_id = $1", [b.breezeId]);
  await logChange(db, b.breezeId, fullName(b), "created in Planning Center", null, pcoId);
  await applyOps(db, cfg, b.breezeId, pcoId, fullName(b), sent, diff(sent, want), deps);
}

// ── the run ────────────────────────────────────────────────────────────────
export async function runPeople(db: Pool, deps: RunDeps = {}): Promise<PeopleRunResult> {
  if (running) return { ok: false, error: "A people sync is already running", changed: 0, held: 0, heldAll: false };
  running = true;
  try { return await run(db, deps); } finally { running = false; }
}

async function run(db: Pool, deps: RunDeps): Promise<PeopleRunResult> {
  const runId = (await db.query("INSERT INTO people_runs DEFAULT VALUES RETURNING id")).rows[0].id;
  const finish = async (r: PeopleRunResult, readCount: number | null = null) => {
    await db.query("UPDATE people_runs SET finished_at = now(), ok = $2, error = $3, read_count = $4, changed = $5, held = $6, held_all = $7 WHERE id = $1",
      [runId, r.ok, r.error, readCount, r.changed, r.held, r.heldAll]);
    return r;
  };
  const fail = (error: string, n: number | null = null) => finish({ ok: false, error, changed: 0, held: 0, heldAll: false }, n);
  const cfg = await loadConfig(db);
  if (!cfg.breeze || !cfg.pco) return fail("Breeze or Planning Center isn't set up");

  // 1. Read all of Breeze first; any failure means nothing is written.
  let people: BreezePerson[], fields: BreezeField[];
  try {
    fields = await listProfileFields(cfg.breeze, deps);
    people = await listPeople(cfg.breeze, deps);
  } catch (e) { return fail((e as Error).message); }
  const before = (await db.query("SELECT count(*)::int n FROM people_snapshot")).rows[0].n;
  // A small database can legitimately lose a large share; the guard is for real congregations.
  if (before >= SHRINK_MIN && people.length < before * SHRINK)
    return fail(`Breeze returned far fewer people than last time (${people.length} vs ${before}) — nothing was changed`, people.length);
  await db.query("DELETE FROM people_snapshot");
  for (const p of people) await db.query("INSERT INTO people_snapshot VALUES ($1,$2) ON CONFLICT DO NOTHING", [p.breezeId, JSON.stringify(p)]);

  const syncing = (await getSetting(db, "people_syncing")) === "on";
  const links = new Map<string, { pco_id: string; sent: SentState; missing_since: string | null }>(
    (await db.query("SELECT * FROM person_links")).rows.map((r: any) => [r.breeze_id, r]));
  const reviews = new Map<string, any>((await db.query("SELECT * FROM person_review")).rows.map((r: any) => [r.breeze_id, r]));
  const skip = await skipStatuses(db);

  // 2. Link people who aren't linked or waiting in Needs a look.
  const unlinked = people.filter((p) => !links.has(p.breezeId) && !reviews.has(p.breezeId));
  let pcoPeople: PCO.PcoPerson[] = [];
  let maps: FieldMap[], values: ValueMap;
  try {
    const mapped = new Set<string>((await db.query("SELECT breeze_field_id FROM field_map")).rows.map((r: any) => r.breeze_field_id));
    // PCO's people are needed to link, and to offer its membership values when seeding defaults.
    const unvalued = (await db.query("SELECT 1 FROM field_map f WHERE target = 'membership' AND NOT EXISTS (SELECT 1 FROM value_map v WHERE v.breeze_field_id = f.breeze_field_id) LIMIT 1")).rows.length > 0;
    if (unlinked.length || unvalued || fields.some((f) => !mapped.has(f.id))) pcoPeople = await PCO.listPcoPeople(cfg.pco, deps);
  } catch (e) { return fail((e as Error).message, people.length); }
  ({ maps, values } = await loadMaps(db, fields, PCO.membershipTypes(pcoPeople)));
  // The status used for "never create": the membership field, else Breeze's Status field.
  const statusKey = maps.find((m) => m.target === "membership")?.valueKey
    ?? fields.find((f) => /^(member )?status$/i.test(f.name.trim()))?.valueKey;
  const skipped = (p: BreezePerson) => !!statusKey && skip.has(p.fields[statusKey] ?? "");
  const presentIds = new Set(people.map((p) => p.breezeId));

  if (unlinked.length) {
    const linkedPco = new Set([...links.values()].map((l) => l.pco_id));
    // Records linked to someone now missing from Breeze may belong to a re-entered person.
    const reofferPco = new Set([...links].filter(([bid]) => !presentIds.has(bid)).map(([, l]) => l.pco_id));
    const m = matchPeople(unlinked, pcoPeople, new Set(), linkedPco, { currentBreezeIds: presentIds, reofferPco });
    const byPco = new Map(pcoPeople.map((p) => [p.id, p]));
    const byBz = new Map(unlinked.map((p) => [p.breezeId, p]));
    for (const l of m.links) {
      const sent = sentAtLink(byPco.get(l.pcoId)!, desiredFor(byBz.get(l.breezeId)!, maps, values));
      await db.query("INSERT INTO person_links (breeze_id, pco_id, sent) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [l.breezeId, l.pcoId, JSON.stringify(sent)]);
      links.set(l.breezeId, { pco_id: l.pcoId, sent, missing_since: null });
    }
    for (const c of m.candidates) {
      if (skipped(byBz.get(c.breezeId)!)) continue;
      // Stored with enough detail to show both people side by side.
      const cands = c.pcoIds.map((id) => byPco.get(id)!).map((x) => ({
        pcoId: x.id, name: `${x.firstName} ${x.lastName}`.trim(), emails: x.emails.map((e) => e.address), phones: x.phones.map((ph) => ph.number) }));
      await db.query("INSERT INTO person_review (breeze_id, kind, candidates) VALUES ($1,'candidates',$2) ON CONFLICT DO NOTHING", [c.breezeId, JSON.stringify(cands)]);
    }
    for (const id of m.breezeOnly) {
      if (skipped(byBz.get(id)!)) continue;
      // Once syncing, a person nobody needs to look at is simply created (step 4).
      if (!syncing) await db.query("INSERT INTO person_review (breeze_id, kind) VALUES ($1,'breeze_only') ON CONFLICT DO NOTHING", [id]);
      else reviews.set(id, { breeze_id: id, kind: "breeze_only", decided: "create" });
    }
  }
  if (!syncing) return finish({ ok: true, error: "", changed: 0, held: 0, heldAll: false }, people.length);

  // 3. Plan.
  const present = new Map(people.map((p) => [p.breezeId, p]));
  const planned: Array<Planned & { pcoId?: string; sent?: SentState; want?: Desired; person?: BreezePerson }> = [];
  for (const [breezeId, l] of links) {
    const p = present.get(breezeId);
    if (p) {
      if (l.missing_since) await db.query("UPDATE person_links SET missing_since = NULL WHERE breeze_id = $1", [breezeId]);
      const want = desiredFor(p, maps, values);
      planned.push({ breezeId, name: fullName(p), ops: diff(l.sent, want), create: false, pcoId: l.pco_id, sent: l.sent, want, person: p });
    } else {
      if (!l.missing_since) await db.query("UPDATE person_links SET missing_since = now() WHERE breeze_id = $1", [breezeId]);
      const name = `${l.sent.attrs.first_name ?? ""} ${l.sent.attrs.last_name ?? ""}`.trim();
      const ops: Op[] = l.sent.attrs.status === "inactive" ? [] : [{ kind: "patch", attrs: { status: "inactive" } }];
      planned.push({ breezeId, name, ops, create: false, pcoId: l.pco_id, sent: l.sent });
    }
  }
  for (const [breezeId, r] of reviews) {
    const p = present.get(breezeId);
    if (r.decided === "create" && p && !links.has(breezeId) && !skipped(p))
      planned.push({ breezeId, name: fullName(p), ops: [], create: true, want: desiredFor(p, maps, values), person: p });
  }

  // Unmapped values etc., counted across people, for the page.
  const warnCount = new Map<string, number>();
  for (const p of planned) for (const wmsg of p.want?.warnings ?? []) warnCount.set(wmsg, (warnCount.get(wmsg) ?? 0) + 1);
  await setSetting(db, "people_warnings", JSON.stringify([...warnCount].map(([m, n]) => `${m} (${n} ${n === 1 ? "person" : "people"})`)));

  // 4. Households are planned now so they count toward the hold. People missing from this
  // read, or whose change is held, are never taken out of a household this run.
  const flagged = new Map<string, string>();
  for (const p of planned) { const r = flagReason(p, p.sent ?? null); if (r && (p.ops.length || p.create)) flagged.set(p.breezeId, r); }
  const protect = new Set<string>(planned.filter((p) => !present.has(p.breezeId) || flagged.has(p.breezeId)).map((p) => p.pcoId!).filter(Boolean));
  let householdOps: HouseholdOp[];
  // With rules saved, they decide who can be a household's primary contact: household adults first.
  const rules = await groupRules(db);
  const families = rules ? people.map((p) => {
    const g = groupOf(p, rules);
    if (g === "leave") return p;
    return { ...p, familyRole: g !== "adult" ? "child" as const : p.familyRole === "child" ? "other" as const : p.familyRole };
  }) : people;
  try { householdOps = await planHouseholdOps(db, cfg.pco, families, protect, deps); }
  catch (e) { return fail((e as Error).message, people.length); }

  // 5. Hold. A whole-run hold is released only by an approval of this same plan (or of a plan
  // it is part of — an approved run that was interrupted carries on without asking again).
  await db.query("DELETE FROM people_held");
  const limits = { people: await intSetting(db, "people_hold_people", 50), inactive: await intSetting(db, "people_hold_inactive", 10) };
  const removals = householdOps.filter((o) => o.kind === "remove").length;
  const wholeRun = holdWholeRun(planned, limits)
    ?? (removals > limits.inactive ? `${removals} people would be taken out of their households at once` : null);
  const items = [
    ...planned.flatMap((p) => (p.create ? [`${p.breezeId}:create`] : p.ops.map((o) => `${p.breezeId}:${JSON.stringify(o)}`))),
    ...householdOps.map((o) => `household:${JSON.stringify(o)}`),
  ];
  let approved: string[] = [];
  try { approved = JSON.parse((await getSetting(db, "people_run_approved")) || "[]"); } catch { approved = []; }
  const approvedSet = new Set(Array.isArray(approved) ? approved : []);
  if (wholeRun && !(approvedSet.size && items.every((i) => approvedSet.has(i)))) {
    const toHold = planned.filter((p) => p.ops.length || p.create);
    await setSetting(db, "people_held_reason", wholeRun);
    await setSetting(db, "people_held_plan", JSON.stringify(items));
    for (const p of toHold)
      await db.query("INSERT INTO people_held (breeze_id, reason, ops) VALUES ($1,$2,$3)", [p.breezeId, wholeRun, JSON.stringify(p.create ? [{ kind: "create" }] : p.ops)]);
    return finish({ ok: true, error: "", changed: 0, held: toHold.length, heldAll: true }, people.length);
  }
  await setSetting(db, "people_held_reason", "");

  // 6. Write. Pause takes effect between people.
  const stillOn = async () => (await getSetting(db, "people_syncing")) === "on";
  let changed = 0, held = 0;
  for (const p of planned) {
    if (!p.ops.length && !p.create) continue;
    const reason = flagged.get(p.breezeId);
    if (reason) {
      await db.query("INSERT INTO people_held (breeze_id, reason, ops) VALUES ($1,$2,$3)", [p.breezeId, reason, JSON.stringify(p.ops)]);
      held++;
      continue;
    }
    if (!(await stillOn())) return finish({ ok: false, error: "Paused", changed, held, heldAll: false }, people.length);
    try {
      if (p.create) await createOne(db, cfg.pco, p.person!, p.want!, deps);
      else await applyOps(db, cfg.pco, p.breezeId, p.pcoId!, p.name, p.sent!, p.ops, deps);
      changed++;
    } catch (e) {
      const msg = (e as Error).message;
      await db.query(`INSERT INTO people_errors (breeze_id, message) VALUES ($1,$2)
        ON CONFLICT (breeze_id) DO UPDATE SET message = $2, at = now()`, [p.breezeId, msg]);
      // Rate limited: everyone after this would fail too; the next run continues.
      if (isRateLimit(msg)) return finish({ ok: false, error: msg, changed, held, heldAll: false }, people.length);
    }
  }
  if (!(await stillOn())) return finish({ ok: false, error: "Paused", changed, held, heldAll: false }, people.length);
  try {
    changed += await applyHouseholdOps(db, cfg.pco, householdOps, deps);
    const placed = householdOps.flatMap((o) => (o.kind === "create" ? o.memberPcoIds : o.kind === "add" ? [o.pcoId] : []));
    await markRolesDue(db, placed);
    await applyRoles(db, cfg.pco, deps);
  }
  catch (e) { return finish({ ok: false, error: (e as Error).message, changed, held, heldAll: false }, people.length); }
  // The approved plan is done; anything new from here on needs a fresh OK.
  await setSetting(db, "people_run_approved", "");
  return finish({ ok: true, error: "", changed, held, heldAll: false }, people.length);
}

// ── decisions from the page ────────────────────────────────────────────────
/** Approves exactly the plan that was held (shown on the page), nothing added since. */
export async function approveRun(db: Pool): Promise<{ ok: boolean; error?: string }> {
  if (!(await getSetting(db, "people_held_reason"))) return { ok: false, error: "Nothing is waiting for approval" };
  await setSetting(db, "people_run_approved", (await getSetting(db, "people_held_plan")) || "[]");
  return { ok: true };
}

/**
 * Approves one held person: re-reads them from Breeze and writes what's needed now. Presence
 * comes from the last full read (Breeze still answers by id for archived people). Only while
 * syncing is on, only for someone actually held, and never alongside a running sync.
 */
export async function approveHeld(db: Pool, breezeId: string, deps: RunDeps = {}): Promise<{ ok: boolean; error?: string }> {
  if ((await getSetting(db, "people_syncing")) !== "on") return { ok: false, error: "Syncing is paused — start it first" };
  if (!(await db.query("SELECT 1 FROM people_held WHERE breeze_id = $1", [breezeId])).rows[0]) return { ok: false, error: "Nothing is waiting for that person" };
  if (running) return { ok: false, error: "A people sync is running — try again in a moment" };
  const cfg = await loadConfig(db);
  if (!cfg.breeze || !cfg.pco) return { ok: false, error: "Breeze or Planning Center isn't set up" };
  running = true;
  try {
    const l = (await db.query("SELECT * FROM person_links WHERE breeze_id = $1", [breezeId])).rows[0];
    const inRead = (await db.query("SELECT 1 FROM people_snapshot WHERE breeze_id = $1", [breezeId])).rows[0];
    if (!inRead) {
      if (!l) return { ok: false, error: "That person isn't in Breeze any more" };
      const ops: Op[] = l.sent.attrs.status === "inactive" ? [] : [{ kind: "patch", attrs: { status: "inactive" } }];
      await applyOps(db, cfg.pco, breezeId, l.pco_id, `${l.sent.attrs.first_name ?? ""} ${l.sent.attrs.last_name ?? ""}`.trim(), l.sent, ops, deps);
    } else {
      const p = await getPerson(cfg.breeze, breezeId, deps);
      if (!p) return { ok: false, error: "Couldn't re-read that person from Breeze — try again" };
      const { maps, values } = await loadMaps(db, await listProfileFields(cfg.breeze, deps), []);
      if (!l) await createOne(db, cfg.pco, p, desiredFor(p, maps, values), deps);
      else await applyOps(db, cfg.pco, breezeId, l.pco_id, fullName(p), l.sent, diff(l.sent, desiredFor(p, maps, values)), deps);
    }
    await db.query("DELETE FROM people_held WHERE breeze_id = $1", [breezeId]);
    return { ok: true };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
  finally { running = false; }
}

/**
 * "Keep Planning Center as is": PCO keeps the flagged value (the name, or the active status) and
 * the helper stops proposing it. The person's other changes still go through on the next sync.
 */
export async function discardHeld(db: Pool, breezeId: string): Promise<void> {
  const h = (await db.query("SELECT * FROM people_held WHERE breeze_id = $1", [breezeId])).rows[0];
  const l = (await db.query("SELECT * FROM person_links WHERE breeze_id = $1", [breezeId])).rows[0];
  if (h && l) {
    const keys = h.reason === "name change" ? ["first_name", "last_name"] : h.reason === "set inactive" ? ["status"] : null;
    let sent: SentState = l.sent;
    for (const op of h.ops as Op[]) {
      if (op.kind === "patch") {
        const attrs = keys ? Object.fromEntries(Object.entries(op.attrs).filter(([k]) => keys.includes(k))) : op.attrs;
        sent = applyOk(sent, { kind: "patch", attrs });
      } else if (op.kind === "custom" && !keys) sent = applyOk(sent, op);
    }
    await saveSent(db, breezeId, sent);
  }
  await db.query("DELETE FROM people_held WHERE breeze_id = $1", [breezeId]);
}

export async function resolveReview(db: Pool, breezeId: string, action: { same: string } | { create: true } | { skip: true }, deps: RunDeps = {}): Promise<{ ok: boolean; error?: string }> {
  if ("skip" in action) { await db.query("UPDATE person_review SET decided = 'skip' WHERE breeze_id = $1", [breezeId]); return { ok: true }; }
  if ("create" in action) { await db.query("UPDATE person_review SET decided = 'create' WHERE breeze_id = $1", [breezeId]); return { ok: true }; }
  const cfg = await loadConfig(db);
  if (!cfg.breeze || !cfg.pco) return { ok: false, error: "Breeze or Planning Center isn't set up" };
  const other = (await db.query("SELECT breeze_id, missing_since FROM person_links WHERE pco_id = $1", [action.same])).rows[0];
  // A record linked to someone now gone from Breeze can be taken over (a re-entered person).
  if (other && !other.missing_since) return { ok: false, error: "That Planning Center person is already linked to someone else" };
  const snap = (await db.query("SELECT data FROM people_snapshot WHERE breeze_id = $1", [breezeId])).rows[0];
  if (!snap) return { ok: false, error: "That Breeze person isn't in the last read — sync again" };
  try {
    const pco = (await PCO.listPcoPeople(cfg.pco, deps)).find((p) => p.id === action.same);
    if (!pco) return { ok: false, error: "That Planning Center person wasn't found" };
    const { maps, values } = await loadMaps(db, await listProfileFields(cfg.breeze, deps), []);
    const sent = sentAtLink(pco, desiredFor(snap.data, maps, values));
    if (other) await db.query("DELETE FROM person_links WHERE breeze_id = $1", [other.breeze_id]);
    await db.query("INSERT INTO person_links (breeze_id, pco_id, sent) VALUES ($1,$2,$3)", [breezeId, action.same, JSON.stringify(sent)]);
    await db.query("DELETE FROM person_review WHERE breeze_id = $1", [breezeId]);
    return { ok: true };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}
