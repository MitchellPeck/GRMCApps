import { config } from "./config";
import { ensureSchema } from "./db";
import { buildApp } from "./app";
import { readOnlyOn } from "./read-only";

const { app } = buildApp();

async function start() {
  await ensureSchema();
  await app.listen({ host: "0.0.0.0", port: config.port });
  app.log.info(`approvals listening on ${config.port}${readOnlyOn() ? " (read-only: Sign-off has moved to the platform)" : ""}`);
}

start().catch((err) => {
  app.log.error(err);
  process.exit(1);
});
