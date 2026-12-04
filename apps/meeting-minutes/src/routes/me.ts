import { FastifyInstance } from "fastify";
import { getIdentity } from "../identity";

export async function meRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/me", async (req) => {
    const id = getIdentity(req);
    // isAdmin only decides what the page offers; the routes check it themselves.
    return { ok: true, email: id.email, name: id.name, isAdmin: id.isAdmin };
  });
}
