import { FastifyInstance } from "fastify";
import { Pool } from "pg";
import type { FetchFn } from "../types";
import { buildStatus } from "../views";
import { runCheck } from "../run";
import * as A from "../actions";

export interface RouteOpts { db: Pool; fetchFn?: FetchFn; sleep?: (ms: number) => Promise<void> }

const str = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length < 200;

export async function statusRoutes(app: FastifyInstance, opts: RouteOpts): Promise<void> {
  const { db } = opts;
  const answer = (reply: any, r: A.Result<any>) => (r.ok ? r : reply.code(409).send(r));

  app.get("/api/status", async () => buildStatus(db));

  app.post("/api/check", async (_req, reply) => {
    const r = await runCheck(db, { fetchFn: opts.fetchFn, sleep: opts.sleep });
    if (!r.ok && /already running/.test(r.error)) return reply.code(409).send(r);
    return r;
  });

  app.post("/api/downloads", async (req, reply) => {
    const calendarId = (req.body as any)?.calendarId;
    if (!str(calendarId)) return reply.code(400).send({ ok: false, error: "calendarId required" });
    const r = await A.createDownload(db, calendarId);
    if (!r.ok) return reply.code(409).send(r);
    return reply
      .header("Content-Type", "text/calendar; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="${r.filename}"`)
      .send(r.ics);
  });

  app.post("/api/downloads/:id/release", async (req, reply) => {
    const id = Number((req.params as any).id);
    if (!Number.isInteger(id)) return reply.code(400).send({ ok: false, error: "bad id" });
    return A.releaseDownload(db, id);
  });

  app.post("/api/events/:id/send-again", async (req) => A.sendAgain(db, (req.params as any).id));
  app.post("/api/events/:id/done", async (req) => A.markDone(db, (req.params as any).id));
  app.post("/api/events/:id/same", async (req, reply) => {
    const pcoId = (req.body as any)?.pcoId;
    if (!str(pcoId)) return reply.code(400).send({ ok: false, error: "pcoId required" });
    return answer(reply, await A.sameEvent(db, (req.params as any).id, pcoId));
  });
  app.post("/api/events/:id/different", async (req, reply) => {
    const pcoId = (req.body as any)?.pcoId;
    if (!str(pcoId)) return reply.code(400).send({ ok: false, error: "pcoId required" });
    return A.differentEvent(db, (req.params as any).id, pcoId);
  });

  app.post("/api/forms/:id/sort", async (req, reply) => {
    const counts = (req.body as any)?.counts;
    if (typeof counts !== "boolean") return reply.code(400).send({ ok: false, error: "counts must be true or false" });
    return A.sortForm(db, (req.params as any).id, counts);
  });
  app.post("/api/forms/:id/same", async (req, reply) => {
    const signupId = (req.body as any)?.signupId;
    if (!str(signupId)) return reply.code(400).send({ ok: false, error: "signupId required" });
    return answer(reply, await A.sameSignup(db, (req.params as any).id, signupId));
  });
  app.post("/api/forms/:id/different", async (req, reply) => {
    const signupId = (req.body as any)?.signupId;
    if (!str(signupId)) return reply.code(400).send({ ok: false, error: "signupId required" });
    return A.differentSignup(db, (req.params as any).id, signupId);
  });

  app.get("/api/locations", async () =>
    (await db.query("SELECT location_id id, name FROM breeze_locations ORDER BY name = '' DESC, name, location_id")).rows);
  app.put("/api/locations/:id", async (req, reply) => {
    const name = (req.body as any)?.name;
    if (typeof name !== "string") return reply.code(400).send({ ok: false, error: "name required" });
    return A.nameLocation(db, (req.params as any).id, name);
  });
}
