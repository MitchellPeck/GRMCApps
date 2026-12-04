import { FastifyInstance } from "fastify";
import { Pool } from "pg";
import type { FetchFn } from "../types";
import { ADMIN_ONLY_ERROR, getIdentity } from "../identity";
import { getSetting } from "../settings";
import { cleanSubdomain, getSettingsView, loadConfig, setSetting } from "../settings";
import { listCalendars } from "../breeze";
import { listPcoCalendars } from "../pco";

export async function settingsRoutes(app: FastifyInstance, opts: { db: Pool; fetchFn?: FetchFn }): Promise<void> {
  const { db } = opts;

  app.get("/api/settings", async () => getSettingsView(db));

  app.put("/api/settings", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const bad = (error: string) => reply.code(400).send({ ok: false, error });
    if (b.breezeSubdomain !== undefined && (typeof b.breezeSubdomain !== "string" || !cleanSubdomain(b.breezeSubdomain)))
      return bad("Breeze subdomain should be just the part before .breezechms.com");
    if (b.timezone !== undefined) {
      try { new Intl.DateTimeFormat("en-US", { timeZone: String(b.timezone) }); } catch { return bad("Unknown time zone"); }
    }
    if (b.horizonMonths !== undefined && !(Number.isInteger(b.horizonMonths) && (b.horizonMonths as number) >= 1 && (b.horizonMonths as number) <= 24))
      return bad("Months ahead must be 1 to 24");
    // Keys are sent as header text: anything but printable ASCII would break the request
    // and could end up quoted in an error message.
    const KEYS = [["breezeApiKey", "breeze_api_key"], ["pcoAppId", "pco_app_id"], ["pcoSecret", "pco_secret"]] as const;
    for (const [field] of KEYS) {
      const v = b[field];
      if (typeof v === "string" && v.trim() && !/^[\x21-\x7e]+$/.test(v.trim()))
        return bad("Keys can't contain spaces or line breaks — paste the key on its own");
    }
    // The connections are a hub administrator's: the keys, and the Breeze address the
    // saved key is sent to. A blank key means "keep it", and an address sent back
    // unchanged isn't a change, so anyone can still save the time zone and months ahead.
    const newKey = KEYS.some(([field]) => typeof b[field] === "string" && (b[field] as string).trim() !== "");
    const newAddress = b.breezeSubdomain !== undefined
      && cleanSubdomain(b.breezeSubdomain as string) !== cleanSubdomain(await getSetting(db, "breeze_subdomain"));
    if ((newKey || newAddress) && !getIdentity(req).isAdmin)
      return reply.code(403).send({ ok: false, error: ADMIN_ONLY_ERROR });
    if (b.breezeSubdomain !== undefined) await setSetting(db, "breeze_subdomain", cleanSubdomain(b.breezeSubdomain as string)!);
    if (b.timezone !== undefined) await setSetting(db, "timezone", String(b.timezone));
    if (b.horizonMonths !== undefined) await setSetting(db, "horizon_months", String(b.horizonMonths));
    // Blank secret fields mean "keep what's saved": the page never has the old value to send back.
    for (const [field, key] of KEYS) {
      const v = b[field];
      if (typeof v === "string" && v.trim()) await setSetting(db, key, v.trim());
    }
    return getSettingsView(db);
  });

  app.get("/api/calendars", async () => {
    const cfg = await loadConfig(db);
    const errors: string[] = [];
    const saved = new Map<string, any>((await db.query("SELECT * FROM calendar_map")).rows.map((r: any) => [r.breeze_calendar_id, r]));
    let live: Array<{ id: string; name: string }> = [];
    if (cfg.breeze) {
      try { live = await listCalendars(cfg.breeze, opts.fetchFn); } catch (e) { errors.push(`Breeze: ${(e as Error).message}`); }
    }
    let pco: Array<{ id: string; name: string }> = [];
    if (cfg.pco) {
      try { pco = await listPcoCalendars(cfg.pco, { fetchFn: opts.fetchFn }); } catch (e) { errors.push(`Planning Center: ${(e as Error).message}`); }
    }
    // While Breeze can't be read, show what was saved so the mapping is still visible.
    const ids = live.length ? live : [...saved.values()].map((r) => ({ id: r.breeze_calendar_id, name: r.breeze_name }));
    const breeze = ids.map((c) => {
      const s = saved.get(c.id);
      return { id: c.id, name: c.name, pcoCalendarId: s?.pco_calendar_id ?? "", pcoCalendarName: s?.pco_calendar_name ?? "", ignored: s ? s.ignored : true };
    });
    return { breeze, pco, errors };
  });

  app.put("/api/calendars", async (req, reply) => {
    const rows = req.body;
    const ok = (v: unknown, max = 200) => typeof v === "string" && v.length <= max;
    if (!Array.isArray(rows) || !rows.every((r: any) => r && ok(r.id) && r.id && ok(r.name) && ok(r.pcoCalendarId) && ok(r.pcoCalendarName) && typeof r.ignored === "boolean"))
      return reply.code(400).send({ ok: false, error: "Each calendar needs id, name, pcoCalendarId, pcoCalendarName and ignored" });
    for (const r of rows as any[])
      await db.query(
        `INSERT INTO calendar_map VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (breeze_calendar_id) DO UPDATE SET breeze_name=$2, pco_calendar_id=$3, pco_calendar_name=$4, ignored=$5`,
        [r.id, r.name, r.pcoCalendarId, r.pcoCalendarName, r.ignored]
      );
    return { ok: true };
  });
}
