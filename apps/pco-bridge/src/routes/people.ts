import { FastifyInstance } from "fastify";
import { Pool } from "pg";
import type { FetchFn } from "../types";
import { getSetting, loadConfig, setSetting } from "../settings";
import { ADMIN_ONLY_ERROR, getIdentity, requireHubAdmin } from "../identity";
import { peopleStatus } from "../people/people-status";
import { runPeople, approveHeld, discardHeld, approveRun, resolveReview } from "../people/run-people";
import { listProfileFields } from "../people/breeze-people";
import { listFieldDefinitions, listPcoPeople, membershipTypes } from "../people/pco-people";
import { membershipView, saveMembership } from "../people/membership";
import { KINDS, startUpdate, updateProgress, birthdayView } from "../people/everyone";
import { groupsView, saveGroups, validGroups } from "../people/groups";
import { photosView, startPhotos } from "../people/photos";
import { duplicatesView, keepBoth, mergeProgress, startMerge, validPairs } from "../people/duplicates";
import { ATTR_TARGETS, defaultFieldMap, validTarget } from "../people/mapping";

export interface PeopleRouteOpts { db: Pool; fetchFn?: FetchFn; sleep?: (ms: number) => Promise<void> }

const str = (v: unknown, max = 200): v is string => typeof v === "string" && v.length <= max;

export async function peopleRoutes(app: FastifyInstance, opts: PeopleRouteOpts): Promise<void> {
  const { db } = opts;
  const deps = { fetchFn: opts.fetchFn, sleep: opts.sleep };
  const bad = (reply: any, error: string) => reply.code(400).send({ ok: false, error });
  const refuse = (reply: any, error: string) => reply.code(409).send({ ok: false, error });
  // What changes many Planning Center records at once, or decides what a sync writes, is a hub
  // administrator's. One person at a time (Needs a look, one held change, one photo), Sync now and
  // Pause stay open to everyone with the app: Pause is the stop button.
  const admin = { preHandler: requireHubAdmin };

  app.get("/api/people/status", async () => peopleStatus(db));

  app.post("/api/people/sync", async (_req, reply) => {
    const r = await runPeople(db, deps);
    if (r.ok) await startPhotos(db, { auto: true }, deps); // carries on in the background
    return !r.ok && /already running/.test(r.error) ? refuse(reply, r.error) : r;
  });

  app.post("/api/people/start", admin, async (_req, reply) => {
    const read = (await db.query("SELECT 1 FROM people_runs WHERE ok AND read_count IS NOT NULL LIMIT 1")).rows[0];
    if (!read) return refuse(reply, "Press Sync now first, and check Needs a look");
    const open = (await db.query("SELECT 1 FROM person_review WHERE decided IS NULL LIMIT 1")).rows[0];
    if (open) return refuse(reply, "Finish Needs a look first");
    await setSetting(db, "people_syncing", "on");
    return { ok: true };
  });
  app.post("/api/people/pause", async () => {
    await setSetting(db, "people_syncing", "off");
    await setSetting(db, "people_run_approved", ""); // an approval doesn't survive a pause
    return { ok: true };
  });

  app.post("/api/people/review/:id", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const chosen = [b.same !== undefined, b.create === true, b.skip === true].filter(Boolean).length;
    if (chosen !== 1 || (b.same !== undefined && !str(b.same))) return bad(reply, "Choose one: same, create or skip");
    const action = b.same !== undefined ? { same: b.same as string } : b.create ? { create: true as const } : { skip: true as const };
    const r = await resolveReview(db, (req.params as any).id, action, deps);
    return r.ok ? r : refuse(reply, r.error ?? "Couldn't do that");
  });

  app.post("/api/people/held/approve-run", admin, async (_req, reply) => {
    const r = await approveRun(db);
    return r.ok ? r : refuse(reply, r.error ?? "Couldn't do that");
  });
  app.post("/api/people/held/:id/approve", async (req, reply) => {
    const r = await approveHeld(db, (req.params as any).id, deps);
    return r.ok ? r : refuse(reply, r.error ?? "Couldn't do that");
  });
  app.post("/api/people/held/:id/discard", async (req) => { await discardHeld(db, (req.params as any).id); return { ok: true }; });

  // ── mapping ──────────────────────────────────────────────────────────────
  app.get("/api/people/fields", async (_req, reply) => {
    const cfg = await loadConfig(db);
    if (!cfg.breeze || !cfg.pco) return refuse(reply, "Breeze or Planning Center isn't set up");
    const errors: string[] = [];
    let fields: Awaited<ReturnType<typeof listProfileFields>> = [];
    try { fields = await listProfileFields(cfg.breeze, deps); } catch (e) { errors.push(`Breeze: ${(e as Error).message}`); }
    let defs: Array<{ id: string; name: string }> = [];
    try { defs = await listFieldDefinitions(cfg.pco, deps); } catch (e) { errors.push(`Planning Center: ${(e as Error).message}`); }
    const saved = new Map<string, string>((await db.query("SELECT breeze_field_id, target FROM field_map")).rows.map((r: any) => [r.breeze_field_id, r.target]));
    const targets = [
      { value: "skip", label: "Don't sync" },
      { value: "membership", label: "Membership" },
      { value: "emails", label: "Emails" }, { value: "phones", label: "Phone numbers" }, { value: "addresses", label: "Addresses" },
      ...ATTR_TARGETS.map((a) => ({ value: `attr:${a}`, label: a.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()) })),
      ...defs.map((d) => ({ value: `custom:${d.id}`, label: `Custom: ${d.name}` })),
    ];
    // Until the first sync saves a mapping, the defaults are what will be used.
    const dflt = new Map(defaultFieldMap(fields).map((m) => [m.breezeFieldId, m.target]));
    return {
      fields: fields.filter((f) => f.type !== "name" && f.type !== "family")
        .map((f) => ({ breezeFieldId: f.id, breezeName: f.name, type: f.type, options: f.options, target: saved.get(f.id) ?? dflt.get(f.id) ?? "skip" })),
      targets, errors,
    };
  });

  app.put("/api/people/fields", admin, async (req, reply) => {
    const rows = req.body;
    if (!Array.isArray(rows) || !rows.every((r: any) => r && str(r.breezeFieldId) && r.breezeFieldId && str(r.breezeName) && str(r.target) && validTarget(r.target)))
      return bad(reply, "Each field needs breezeFieldId, breezeName and a known target");
    for (const r of rows as any[])
      await db.query("INSERT INTO field_map VALUES ($1,$2,$3) ON CONFLICT (breeze_field_id) DO UPDATE SET breeze_name = $2, target = $3",
        [r.breezeFieldId, r.breezeName, r.target]);
    return { ok: true };
  });

  app.get("/api/people/values/:id", async (req, reply) => {
    const cfg = await loadConfig(db);
    if (!cfg.breeze || !cfg.pco) return refuse(reply, "Breeze or Planning Center isn't set up");
    const id = (req.params as any).id;
    const all = await listProfileFields(cfg.breeze, deps);
    const field = all.find((f) => f.id === id);
    if (!field) return reply.code(404).send({ ok: false, error: "No such Breeze field" });
    const target = (await db.query("SELECT target FROM field_map WHERE breeze_field_id = $1", [id])).rows[0]?.target
      ?? defaultFieldMap(all).find((m) => m.breezeFieldId === id)?.target ?? "skip";
    let choices: string[] = [];
    if (target === "membership") choices = membershipTypes(await listPcoPeople(cfg.pco, deps));
    else if (target === "attr:gender") choices = ["Male", "Female"];
    const map = Object.fromEntries((await db.query("SELECT breeze_value, pco_value FROM value_map WHERE breeze_field_id = $1", [id])).rows
      .map((r: any) => [r.breeze_value, r.pco_value]));
    return { options: field.options, choices, map };
  });

  app.put("/api/people/values/:id", admin, async (req, reply) => {
    const rows = req.body;
    if (!Array.isArray(rows) || !rows.every((r: any) => r && str(r.breezeValue) && str(r.pcoValue)))
      return bad(reply, "Each value needs breezeValue and pcoValue");
    const id = (req.params as any).id;
    await db.query("DELETE FROM value_map WHERE breeze_field_id = $1", [id]);
    for (const r of rows as any[])
      if (r.pcoValue.trim()) await db.query("INSERT INTO value_map VALUES ($1,$2,$3)", [id, r.breezeValue, r.pcoValue.trim()]);
    return { ok: true };
  });

  app.get("/api/people/membership", async (_req, reply) => {
    try { return await membershipView(db, deps); } catch (e) { return refuse(reply, (e as Error).message); }
  });
  app.put("/api/people/membership", admin, async (req, reply) => {
    const rows = req.body;
    if (!Array.isArray(rows) || !rows.every((r: any) => r && str(r.breezeValue) && r.breezeValue && str(r.pcoValue)))
      return bad(reply, "Each status needs breezeValue and pcoValue");
    try { await saveMembership(db, rows as any[], deps); return { ok: true }; } catch (e) { return refuse(reply, (e as Error).message); }
  });
  // Update everyone: membership, birthdate or child.
  app.get("/api/people/update", async () => updateProgress());
  app.post("/api/people/update/:kind", admin, async (req, reply) => {
    const kind = KINDS.find((k) => k === (req.params as any).kind);
    if (!kind) return bad(reply, "Unknown update");
    const r = await startUpdate(db, kind, deps);
    return r.ok ? { ok: true } : refuse(reply, r.error ?? "Couldn't do that");
  });
  app.get("/api/people/birthdays", async (_req, reply) => {
    try { return await birthdayView(db, deps); } catch (e) { return refuse(reply, (e as Error).message); }
  });
  app.get("/api/people/groups", async (_req, reply) => {
    try { return await groupsView(db, deps); } catch (e) { return refuse(reply, (e as Error).message); }
  });
  app.put("/api/people/groups", admin, async (req, reply) => {
    if (!validGroups(req.body)) return bad(reply, "Each rule needs a field, a value and child or adult");
    await saveGroups(db, req.body);
    return { ok: true };
  });

  app.get("/api/people/households/duplicates", async (_req, reply) => {
    try { return await duplicatesView(db, deps); } catch (e) { return refuse(reply, (e as Error).message); }
  });
  app.get("/api/people/households/merge", async () => ({ progress: mergeProgress() }));
  app.post("/api/people/households/merge", admin, async (req, reply) => {
    const pairs = (req.body as any)?.pairs;
    if (!validPairs(pairs)) return bad(reply, "Press Find duplicates again");
    const r = await startMerge(db, pairs, deps);
    return r.ok ? { ok: true } : refuse(reply, r.error ?? "Couldn't do that");
  });
  app.post("/api/people/households/distinct", async (req, reply) => {
    const { keep, dup } = (req.body ?? {}) as any;
    if (!validPairs([{ keep, dup }])) return bad(reply, "Unknown household");
    await keepBoth(db, keep, dup);
    return { ok: true };
  });

  app.get("/api/people/photos", async () => photosView(db));
  app.post("/api/people/photos/copy", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (b.everyone !== true && !(str(b.one) && b.one)) return bad(reply, "Choose a person, or everyone");
    if (b.everyone === true && !getIdentity(req).isAdmin) return reply.code(403).send({ ok: false, error: ADMIN_ONLY_ERROR });
    const r = await startPhotos(db, b.everyone === true ? { everyone: true } : { one: b.one as string }, deps);
    return r.ok ? { ok: true } : refuse(reply, r.error ?? "Couldn't do that");
  });

  app.get("/api/people/skip-statuses", async () => {
    try { const v = JSON.parse((await getSetting(db, "people_skip_statuses")) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
  });
  app.put("/api/people/skip-statuses", admin, async (req, reply) => {
    const v = req.body;
    if (!Array.isArray(v) || !v.every((x) => str(x))) return bad(reply, "Send a list of Breeze status values");
    await setSetting(db, "people_skip_statuses", JSON.stringify(v));
    return { ok: true };
  });
}
