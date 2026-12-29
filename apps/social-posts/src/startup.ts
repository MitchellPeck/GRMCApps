// Starting the server: the schema, the one-time catch-ups, the clocks, then
// listening. With SOCIALPOSTS_READ_ONLY=1 only the schema and the listening
// happen: no catch-up writes anything and no clock starts, so the app neither
// sends, syncs nor emails. Everything is passed in so tests can see what ran.

export type ClockName = "recurrences" | "publish-check" | "breeze" | "digest";

export interface Clock {
  name: ClockName;
  everyMs: number;
  /** One run. A clock that must never take the server down catches its own failures. */
  run: () => Promise<void>;
  /** Wait for the first run before listening (and let its failure stop the start). */
  awaitFirst?: boolean;
}

export interface Timers {
  setInterval: (fn: () => void, ms: number) => { unref?: () => unknown };
}

export interface StartDeps {
  readOnly: boolean;
  ensureSchema: () => Promise<void>;
  /** The one-time catch-ups (backfills, migrations, picking sermon transcriptions back up). */
  catchUp: () => Promise<void>;
  clocks: Clock[];
  listen: () => Promise<void>;
  onError: (e: unknown) => void;
  log: (msg: string) => void;
  timers?: Timers;
}

/** Runs each clock once now and then on its interval. Returns the names started. */
export async function startClocks(clocks: Clock[], timers: Timers, onError: (e: unknown) => void): Promise<ClockName[]> {
  const started: ClockName[] = [];
  for (const c of clocks) {
    if (c.awaitFirst) await c.run();
    else c.run().catch(onError);
    timers.setInterval(() => { c.run().catch(onError); }, c.everyMs).unref?.();
    started.push(c.name);
  }
  return started;
}

/** Returns the clocks it started: none while read-only. */
export async function start(d: StartDeps): Promise<ClockName[]> {
  await d.ensureSchema();
  let started: ClockName[] = [];
  if (d.readOnly) {
    d.log("read-only (SOCIALPOSTS_READ_ONLY=1): no catch-ups and no clocks; nothing is sent, synced or emailed");
  } else {
    await d.catchUp();
    started = await startClocks(d.clocks, d.timers ?? { setInterval }, d.onError);
  }
  await d.listen();
  return started;
}
