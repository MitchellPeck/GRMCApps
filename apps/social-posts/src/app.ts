// The Fastify app: every route, the hub-signature check and, with
// SOCIALPOSTS_READ_ONLY=1, the read-only refusals. Built here (not in
// index.ts) so tests can build it without starting the server or its clocks.
import Fastify, { FastifyInstance } from "fastify";
import { Pool } from "pg";
import fastifyStatic from "@fastify/static";
import { join } from "node:path";
import { requireSignedIdentity } from "./identity";
import { isOpenPath } from "./open-paths";
import { refuseChanges } from "./read-only";
import { meRoutes } from "./routes/me";
import { settingsRoutes } from "./routes/settings";
import { metricoolRoutes } from "./routes/metricool";
import { podcastRoutes } from "./routes/podcast";
import { youtubeRoutes } from "./routes/youtube";
import { redactUrl } from "./redact";
import { pipelineRoutes } from "./routes/pipeline";
import { mcpRoutes } from "./routes/mcp";

type Env = Record<string, string | undefined>;
export interface AppRoute { method: string; url: string }

/**
 * The whole app, not yet listening. `routes` is every route it answers, for the
 * tests; `db` stands in for the app's database where a route takes one (tests).
 */
export function buildApp(opts: { readOnly: boolean; logger?: boolean; env?: Env; db?: Pool }): { app: FastifyInstance; routes: AppRoute[] } {
  // Request logs never carry a Google sign-in code (or an old Grace Notes link's token): either one is a way in.
  const app = Fastify({
    trustProxy: true,
    logger: opts.logger === false ? false
      : { serializers: { req: (req) => ({ method: req.method, url: redactUrl(req.url), host: req.host, remoteAddress: req.ip }) } },
  });

  const routes: AppRoute[] = [];
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) routes.push({ method: String(method).toUpperCase(), url: route.url });
  });

  // Once AUTH_HEADER_ENFORCE=1, every request must carry the hub's signature (see
  // identity.ts), except the token-gated paths that sit outside the hub sign-in.
  app.addHook("onRequest", requireSignedIdentity(isOpenPath, opts.env));
  // With SOCIALPOSTS_READ_ONLY=1, nothing can be changed here (see read-only.ts).
  app.addHook("onRequest", refuseChanges(opts.readOnly));

  app.register(fastifyStatic, { root: join(__dirname, "public"), prefix: "/" });
  app.register(meRoutes, { readOnly: opts.readOnly });
  app.register(settingsRoutes, { db: opts.db });
  app.register(metricoolRoutes);
  app.register(podcastRoutes);
  app.register(youtubeRoutes);
  app.register(pipelineRoutes, { db: opts.db });
  app.register(mcpRoutes);
  // The pipeline is the app now; old bookmarks to /pipeline land on it.
  app.get("/pipeline", async (_req, reply) => reply.redirect("/", 301));

  app.get("/healthz", async () => ({ ok: true }));
  return { app, routes };
}
