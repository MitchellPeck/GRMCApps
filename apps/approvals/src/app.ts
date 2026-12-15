import Fastify, { FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyMultipart from "@fastify/multipart";
import { join } from "node:path";
import { requireSignedIdentity } from "./identity";
import { readOnlyOn, refuseChanges } from "./read-only";
import { meRoutes } from "./routes/me";
import { rosterRoutes } from "./routes/roster";
import { requestsRoutes } from "./routes/requests";

type Env = Record<string, string | undefined>;
export interface AppRoute { method: string; url: string }

/** The whole app, not yet listening. `routes` is every route it answers, for the tests. */
export function buildApp(
  opts: { logger?: boolean; env?: Env } = {}
): { app: FastifyInstance; routes: AppRoute[] } {
  const env = opts.env ?? process.env;
  const readOnly = readOnlyOn(env);
  const app = Fastify({ logger: opts.logger ?? true, trustProxy: true });

  const routes: AppRoute[] = [];
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) routes.push({ method: String(method).toUpperCase(), url: route.url });
  });

  // Once AUTH_HEADER_ENFORCE=1, every request must carry the hub's signature (see identity.ts).
  app.addHook("onRequest", requireSignedIdentity((path) => path === "/healthz", env));
  // With APPROVALS_READ_ONLY=1, nothing can be changed here (see read-only.ts).
  app.addHook("onRequest", refuseChanges(readOnly));

  app.register(fastifyMultipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
  app.register(fastifyStatic, { root: join(__dirname, "public"), prefix: "/" });
  app.register(meRoutes, { readOnly });
  app.register(rosterRoutes);
  app.register(requestsRoutes);

  app.get("/healthz", async () => ({ ok: true }));
  return { app, routes };
}
