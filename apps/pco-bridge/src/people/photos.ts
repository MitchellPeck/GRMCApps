// Breeze profile photos → PCO. Its own pass, apart from the people sync's plan, so hundreds of
// photos never hold up other changes. Only ever sets a photo; never clears one.
import { Pool } from "pg";
import { getSetting, loadConfig, setSetting } from "../settings";
import { uploadFile, patchPerson } from "./pco-people";
import { lockPeople, logChange, RunDeps, unlockPeople } from "./run-people";
import type { PcoCfg } from "../pco";
export { photoPath } from "./breeze-people";

const FILES = "https://files.breezechms.com/";
const MAX_BYTES = 20 * 1024 * 1024;
const AUTO_TRIES = 5;   // the 15-minute sync gives up on a photo after this; the button doesn't
const STOP_AFTER = 5;   // the same failure this many times in a row isn't about one photo

/** everyone: the button (also turns automatic copying on). auto: after a sync. one: a Breeze id. */
export type PhotoMode = { everyone: true } | { auto: true } | { one: string };
export interface PhotoProgress { running: boolean; total: number; done: number; copied: number; failed: number; error: string }

interface Row { breezeId: string; pcoId: string; path: string; name: string; ok: boolean; tries: number; error: string }

let progress: PhotoProgress | null = null;

/** Every linked person with a Breeze photo, and what happened to that photo so far. */
async function photoRows(db: Pool): Promise<Row[]> {
  return (await db.query(`
    SELECT l.breeze_id, l.pco_id, s.data->>'photo' AS path, s.data->>'firstName' AS first, s.data->>'lastName' AS last,
           coalesce(p.ok, false) AS ok, coalesce(p.tries, 0) AS tries, coalesce(p.error, '') AS error
    FROM person_links l JOIN people_snapshot s USING (breeze_id)
    LEFT JOIN person_photos p ON p.breeze_id = l.breeze_id AND p.pco_id = l.pco_id AND p.path = s.data->>'photo'
    WHERE s.data->>'photo' IS NOT NULL
    ORDER BY coalesce(p.tries, 0), l.breeze_id`)).rows
    .map((r: any) => ({ breezeId: r.breeze_id, pcoId: r.pco_id, path: r.path, name: `${r.first} ${r.last}`.trim(), ok: r.ok, tries: r.tries, error: r.error }));
}

export async function photosView(db: Pool) {
  const rows = await photoRows(db);
  return {
    on: (await getSetting(db, "people_photos")) === "on",
    withPhoto: rows.length,
    copied: rows.filter((r) => r.ok).length,
    failed: rows.filter((r) => !r.ok && r.error).map((r) => ({ name: r.name, error: r.error })),
    people: rows.map((r) => ({ breezeId: r.breezeId, name: r.name })).sort((a, b) => a.name.localeCompare(b.name)),
    progress,
  };
}

/** Copies in the background; `done` resolves when it ends. */
export async function startPhotos(db: Pool, mode: PhotoMode, deps: RunDeps = {}): Promise<{ ok: boolean; error?: string; done?: Promise<void> }> {
  if ((await getSetting(db, "people_syncing")) !== "on") return { ok: false, error: "Press Start syncing first — nothing is written to Planning Center while syncing is off" };
  if ("auto" in mode && (await getSetting(db, "people_photos")) !== "on") return { ok: false, error: "Photos aren't being copied yet" };
  const { pco } = await loadConfig(db);
  if (!pco) return { ok: false, error: "Planning Center isn't set up" };
  const rows = (await photoRows(db)).filter((r) =>
    "one" in mode ? r.breezeId === mode.one : !r.ok && ("everyone" in mode || r.tries < AUTO_TRIES));
  if ("one" in mode && !rows.length) return { ok: false, error: "That person has no photo in Breeze, or isn't linked to Planning Center" };
  if ("auto" in mode && !rows.length) return { ok: true };
  if (!lockPeople()) return { ok: false, error: "A people sync is running — try again in a few minutes" };
  const p: PhotoProgress = { running: true, total: rows.length, done: 0, copied: 0, failed: 0, error: "" };
  progress = p;
  const done = (async () => {
    if ("everyone" in mode) await setSetting(db, "people_photos", "on");
    await copyAll(db, pco, rows, p, deps);
  })().catch((e) => { p.error = (e as Error).message; }).finally(() => { p.running = false; unlockPeople(); });
  return { ok: true, done };
}

async function copyAll(db: Pool, cfg: PcoCfg, rows: Row[], p: PhotoProgress, deps: RunDeps): Promise<void> {
  let last = "", repeats = 0;
  for (const r of rows) {
    if ((await getSetting(db, "people_syncing")) !== "on") { p.error = "Paused"; return; }
    let error = "";
    try {
      const file = await download(r.path, deps);
      await patchPerson(cfg, r.pcoId, { avatar: await uploadFile(cfg, file, deps) }, deps);
    } catch (e) { error = (e as Error).message; }
    await db.query(`INSERT INTO person_photos (breeze_id, pco_id, path, ok, error, tries) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (breeze_id) DO UPDATE SET pco_id = $2, path = $3, ok = $4, error = $5, tries = $6, at = now()`,
      [r.breezeId, r.pcoId, r.path, !error, error, r.tries + 1]);
    p.done++;
    if (!error) { p.copied++; repeats = 0; last = ""; await logChange(db, r.breezeId, r.name, "photo copied", null, null); continue; }
    p.failed++;
    repeats = error === last ? repeats + 1 : 1;
    last = error;
    if (repeats >= STOP_AFTER) { p.error = error; return; }
  }
}

/** Breeze serves photos from a public file host: no key is sent. */
async function download(path: string, deps: RunDeps): Promise<File> {
  let res: Response;
  try { res = await (deps.fetchFn ?? fetch)(FILES + path, { signal: AbortSignal.timeout(30_000) } as any); }
  catch { throw new Error("Couldn't reach Breeze's photos"); }
  if (res.status !== 200) throw new Error(`Breeze couldn't give the photo (${res.status})`);
  const type = res.headers.get("Content-Type") ?? "";
  if (!type.startsWith("image/")) throw new Error("Breeze's file isn't a picture");
  const bytes = await res.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength > MAX_BYTES) throw new Error("The photo is empty or too big");
  return new File([bytes], path.split("/").pop()!, { type });
}
