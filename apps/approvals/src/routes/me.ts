import { FastifyInstance } from "fastify";
import { getIdentity } from "../identity";

export async function meRoutes(app: FastifyInstance, opts: { readOnly?: boolean } = {}): Promise<void> {
  app.get("/api/me", async (req) => {
    const id = getIdentity(req);
    // isAdmin and readOnly only decide what the page offers; the routes check for themselves.
    return { ok: true, email: id.email, name: id.name, isAdmin: id.isAdmin, readOnly: opts.readOnly === true };
  });
}
