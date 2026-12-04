import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { join } from "node:path";
import { config } from "./config";
import { requireSignedIdentity } from "./identity";
import { ensureSchema, pool } from "./db";
import { meRoutes } from "./routes/me";
import { statusRoutes } from "./routes/status";
import { settingsRoutes } from "./routes/settings";
import { peopleRoutes } from "./routes/people";
import { runCheck } from "./run";
import { runPeople } from "./people/run-people";
import { startPhotos } from "./people/photos";

const app = Fastify({ logger: true, trustProxy: true });

// Once AUTH_HEADER_ENFORCE=1, every request must carry the hub's signature (see identity.ts).
app.addHook("onRequest", requireSignedIdentity((path) => path === "/healthz"));

app.register(fastifyStatic, { root: join(__dirname, "public"), prefix: "/" });
app.register(meRoutes);
app.register(statusRoutes, { db: pool });
app.register(settingsRoutes, { db: pool });
app.register(peopleRoutes, { db: pool });
app.get("/healthz", async () => ({ ok: true }));

// Once a day, plus once shortly after boot. runCheck refuses to overlap a manual check.
const dailyCheck = async () => {
  try {
    const r = await runCheck(pool);
    if (r.ok) app.log.info({ linked: r.linked }, "pco-bridge check");
    else app.log.warn({ error: r.error }, "pco-bridge check did not finish");
  } catch (e) {
    app.log.error(e, "pco-bridge check failed");
  }
};

// People every 15 minutes (plus once 2 minutes after boot). runPeople refuses to overlap
// itself; before "Start syncing" it only reads and matches. Logs carry counts, never names.
const peopleClock = async () => {
  try {
    const r = await runPeople(pool);
    if (r.ok) await startPhotos(pool, { auto: true });
    if (r.ok) app.log.info({ changed: r.changed, held: r.held, heldAll: r.heldAll }, "pco-bridge people sync");
    else if (!/already running/.test(r.error)) app.log.warn({ error: r.error }, "pco-bridge people sync did not finish");
  } catch (e) {
    app.log.error(e, "pco-bridge people sync failed");
  }
};

async function start() {
  await ensureSchema();
  await app.listen({ host: "0.0.0.0", port: config.port });
  app.log.info(`pco-bridge listening on ${config.port}`);
  setTimeout(dailyCheck, 60_000).unref();
  setInterval(dailyCheck, 24 * 60 * 60 * 1000).unref();
  setTimeout(peopleClock, 2 * 60_000).unref();
  setInterval(peopleClock, 15 * 60_000).unref();
}

start().catch((err) => {
  app.log.error(err);
  process.exit(1);
});
