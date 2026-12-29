import { config } from "./config";
import { ensureSchema, pool } from "./db";
import { buildApp } from "./app";
import { readOnlyOn } from "./read-only";
import { Clock, start } from "./startup";
import { backfillOnce } from "./pipeline/sync";
import { migrateDrafting } from "./pipeline/migrate-drafting";
import { recoverSermons, sermonOpts } from "./pipeline/sermons";
import { backfillLinks } from "./pipeline/metricool-links";
import { checkPublished } from "./pipeline/publish-check";
import { syncMetricool } from "./pipeline/metricool-sync";
import { syncBreeze } from "./pipeline/breeze-sync";
import { digestTick } from "./pipeline/digest";
import { referenceDate } from "./schedule";
import { addDays, DEFAULT_TZ } from "./dates";
import { getSetting, setSetting } from "./settings";
import {
  HORIZON_DAYS, IMAGE_RULE_SETTING, RUN_RECURRENCES_SETTING, applyImageRule, materialize, seedRunRecurrences,
} from "./pipeline/recurring";

const readOnly = readOnlyOn();
const { app } = buildApp({ readOnly });

async function catchUp(): Promise<void> {
  const report = await backfillOnce(pool, await referenceDate(pool));
  if (report) app.log.info(report, "content pipeline backfill complete");
  if (!(await getSetting(pool, RUN_RECURRENCES_SETTING))) {
    const seeded = await seedRunRecurrences(pool, await referenceDate(pool));
    await setSetting(pool, RUN_RECURRENCES_SETTING, new Date().toISOString());
    app.log.info({ seeded }, "weekly runs set up as recurring posts");
  }
  if (!(await getSetting(pool, IMAGE_RULE_SETTING))) {
    const fixed = await applyImageRule(pool, await referenceDate(pool));
    await setSetting(pool, IMAGE_RULE_SETTING, new Date().toISOString());
    app.log.info(fixed, "instagram image rule applied to existing posts");
  }
  const linked = await backfillLinks(pool, (await getSetting(pool, "default_timezone")) || DEFAULT_TZ);
  if (linked) app.log.info({ linked }, "Metricool links backfilled from the send log");
  const drafting = await migrateDrafting(pool, await referenceDate(pool));
  if (drafting.ran) app.log.info(drafting, "weekly runs set up as drafting profiles");
  const sermons = await recoverSermons(pool, sermonOpts());
  if (sermons.resumed || sermons.dropped) app.log.info(sermons, "sermon transcriptions picked back up");
}

// Daily, so the calendar always shows HORIZON_DAYS of recurring posts. The first run is awaited.
async function keepRecurrencesAhead(): Promise<void> {
  const today = await referenceDate(pool);
  const created = await materialize(pool, today, addDays(today, HORIZON_DAYS));
  if (created) app.log.info({ created }, "recurring posts generated");
}

// Hand-scheduled posts become Published once their time passes; posts in
// Metricool are synced from its planner. Once now, then every 30 minutes.
async function publishCheck(): Promise<void> {
  // Each step catches its own failure: a bad sync must never take the server down.
  await checkPublished(pool)
    .then((r) => { if (r.published) app.log.info(r, "publish check"); })
    .catch((e) => app.log.warn(e, "publish check failed"));
  await syncMetricool(pool)
    .then((r) => {
      if (r.error) app.log.warn({ error: r.error }, "Metricool sync couldn't read the planner");
      else if (r.failed || r.importFailed || r.relinkFailed) app.log.warn(r, "Metricool sync left some posts for the next run");
      else if (Object.values(r).some((n) => n)) app.log.info(r, "Metricool sync");
    })
    .catch((e) => app.log.warn(e, "Metricool sync failed"));
}

// Breeze: pull events and apply checklists every 3 hours. Not awaited, so a slow Breeze never delays listen.
// Each clock is fully wrapped (nothing can escape as an unhandled rejection) and skips a run while one is still going.
let breezeBusy = false;
async function breezeClock(): Promise<void> {
  if (breezeBusy) return;
  breezeBusy = true;
  try {
    const r = await syncBreeze(pool, await referenceDate(pool));
    if (r.created || r.updated || r.shifted || r.flaggedMissing || r.becameSeries || r.merged || r.grouped || r.failedCalendars.length) app.log.info(r, "breeze sync");
  } catch (e) {
    app.log.warn(e, "breeze sync failed");
  } finally {
    breezeBusy = false;
  }
}

// The Monday/Thursday reminder email: checks whether a send is due every 15 minutes.
let digestBusy = false;
async function digestClock(): Promise<void> {
  if (digestBusy) return;
  digestBusy = true;
  try {
    const r = await digestTick(pool);
    if (r.sent || r.failed) app.log.info(r, "digest");
  } catch (e) {
    app.log.warn(e, "digest failed");
  } finally {
    digestBusy = false;
  }
}

const clocks: Clock[] = [
  { name: "recurrences", everyMs: 24 * 60 * 60 * 1000, run: keepRecurrencesAhead, awaitFirst: true },
  { name: "publish-check", everyMs: 30 * 60 * 1000, run: publishCheck },
  { name: "breeze", everyMs: 3 * 60 * 60 * 1000, run: breezeClock },
  { name: "digest", everyMs: 15 * 60 * 1000, run: digestClock },
];

start({
  readOnly,
  ensureSchema,
  catchUp,
  clocks,
  listen: async () => {
    await app.listen({ host: "0.0.0.0", port: config.port });
    app.log.info(`social-posts listening on ${config.port}`);
  },
  onError: (e) => app.log.error(e),
  log: (msg) => app.log.info(msg),
}).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
