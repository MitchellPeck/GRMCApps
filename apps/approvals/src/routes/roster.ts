import { FastifyInstance } from "fastify";
import { pool } from "../db";
import { requireHubAdmin } from "../identity";
import { addRosterEntry, listRoster, setRosterActive } from "../roster";

interface AddBody { name?: string; email?: string }
interface ToggleBody { active?: boolean }

export async function rosterRoutes(app: FastifyInstance): Promise<void> {
  // Reading stays open to everyone with the app: the approver picker needs it.
  app.get("/api/roster", async (req) => {
    try {
      const includeInactive = (req.query as { all?: string })?.all === "1";
      return { ok: true, roster: await listRoster(pool, includeInactive) };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  // Who may sign off graphics is decided by a hub administrator, not by
  // whoever is asking for sign-off.
  app.post("/api/roster", { preHandler: requireHubAdmin }, async (req, reply) => {
    const b = (req.body ?? {}) as AddBody;
    const r = await addRosterEntry(pool, b.name ?? "", b.email ?? "");
    if (!r.ok) reply.code(400);
    return r;
  });

  app.post("/api/roster/:id", { preHandler: requireHubAdmin }, async (req, reply) => {
    try {
      const id = Number((req.params as { id: string }).id);
      if (!Number.isFinite(id)) { reply.code(400); return { ok: false, error: "Bad id." }; }
      const b = (req.body ?? {}) as ToggleBody;
      await setRosterActive(pool, id, b.active !== false);
      return { ok: true };
    } catch (e) {
      reply.code(500);
      return { ok: false, error: (e as Error).message };
    }
  });
}
