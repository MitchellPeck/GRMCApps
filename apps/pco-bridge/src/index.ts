import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { join } from "node:path";
import { config } from "./config";
import { ensureSchema, pool } from "./db";
import { meRoutes } from "./routes/me";
import { statusRoutes } from "./routes/status";
import { settingsRoutes } from "./routes/settings";
import { peopleRoutes } from "./routes/people";
import { runCheck } from "./run";

const app = Fastify({ logger: true, trustProxy: true });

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

async function start() {
  await ensureSchema();
  await app.listen({ host: "0.0.0.0", port: config.port });
  app.log.info(`pco-bridge listening on ${config.port}`);
  setTimeout(dailyCheck, 60_000).unref();
  setInterval(dailyCheck, 24 * 60 * 60 * 1000).unref();
}

start().catch((err) => {
  app.log.error(err);
  process.exit(1);
});
