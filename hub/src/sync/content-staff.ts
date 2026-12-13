import { createHmac } from "node:crypto";
import { pullConfigured } from "./platform-accounts";

// Pushes the list of people granted the `content` app to the GRMC Online api
// (POST /hub/staff), which uses it to decide who may sign in to the content
// admin. The hub's own `is_admin` ("manages users") is never copied: it does
// not imply content access.

export const CONTENT_APP_SLUG = "content";
export const MAX_STAFF = 2000;
export const MAX_NAME = 200;
export const MAX_EMAIL = 254;
const REQUEST_TIMEOUT_MS = 10_000;
export const SYNC_INTERVAL_MS = 60 * 60 * 1000;

// The format zod's `.email()` enforces in the api (same pattern), so an address the api would
// reject is skipped here instead of making the api 400 the whole list.
const API_EMAIL = /^(?!\.)(?!.*\.\.)([A-Z0-9_'+\-.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9-]*\.)+[A-Z]{2,}$/i;

export interface StaffRow {
  email: string;
  name: string | null;
  active: boolean;
  has_content: boolean;
}

export interface StaffEntry {
  email: string;
  name?: string;
}

// Pure. Active AND granted content; email lower-cased and de-duplicated; name
// trimmed, capped at the api's limit, and omitted when blank. An email over the
// api's limit or not a valid address is skipped (counted via `skipped`) so one bad row can never make
// the api reject the whole list, which would also block revocations.
export function selectContentStaff(
  rows: StaffRow[],
  skipped: { count: number } = { count: 0 }
): StaffEntry[] {
  const seen = new Set<string>();
  const out: StaffEntry[] = [];
  for (const r of rows) {
    if (!r.active || !r.has_content) continue;
    const email = r.email.trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    if (email.length > MAX_EMAIL || !API_EMAIL.test(email)) {
      skipped.count++;
      continue;
    }
    seen.add(email);
    const name = (r.name ?? "").trim().slice(0, MAX_NAME).trim();
    out.push(name ? { email, name } : { email });
  }
  return out.sort((a, b) => a.email.localeCompare(b.email));
}

// x-hub-signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, `${t}.${body}`)>
export function signBody(secret: string, t: number, body: string): string {
  const hex = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${hex}`;
}

export function buildPush(
  staff: StaffEntry[],
  secret: string,
  nowSeconds: number
): { body: string; signature: string } {
  // allowEmpty only ever accompanies a genuinely empty list.
  const body = JSON.stringify(staff.length === 0 ? { staff, allowEmpty: true } : { staff });
  return { body, signature: signBody(secret, nowSeconds, body) };
}

export interface StaffSource {
  // Whether the `content` row exists in the apps registry. If not, "nobody has
  // content" is meaningless (the app was never registered), so we never send.
  contentAppExists: boolean;
  rows: StaffRow[];
}

export interface SyncLog {
  info(msg: string): void;
  warn(obj: unknown, msg: string): void;
}

export interface SyncDeps {
  url: string | undefined;
  secret: string | undefined;
  // The hub is pulling its people from the platform: nothing is pushed.
  pulling?: boolean;
  loadRows: () => Promise<StaffSource>;
  fetchFn: typeof fetch;
  now: () => number; // ms
  log: SyncLog;
}

async function defaultRows(): Promise<StaffSource> {
  const { pool } = await import("../db");
  const app = await pool.query(`SELECT 1 FROM apps WHERE slug = $1`, [CONTENT_APP_SLUG]);
  const r = await pool.query<StaffRow>(
    `SELECT u.email, u.name, u.active,
            EXISTS (
              SELECT 1 FROM user_app_access ua JOIN apps a ON a.id = ua.app_id
               WHERE ua.user_id = u.id AND a.slug = $1
            ) AS has_content
       FROM users u`,
    [CONTENT_APP_SLUG]
  );
  return { contentAppExists: app.rows.length > 0, rows: r.rows };
}

function defaultDeps(): SyncDeps {
  return {
    url: process.env.CONTENT_SYNC_URL?.trim() || undefined,
    secret: process.env.HUB_SYNC_SECRET || undefined,
    pulling: pullConfigured(),
    loadRows: defaultRows,
    fetchFn: fetch,
    now: Date.now,
    log: {
      info: (m) => console.log(`[content-sync] ${m}`),
      warn: (o, m) => console.warn(`[content-sync] ${m}`, o),
    },
  };
}

let skippedLogged = false;

async function pushOnce(deps: SyncDeps): Promise<void> {
  // While the hub reads its people from the platform, its list is only a copy
  // of the platform's: pushing it back could only ever take people away there.
  if (deps.pulling) {
    if (!skippedLogged) {
      skippedLogged = true;
      deps.log.info("skipped: the platform is the list (PLATFORM_ACCOUNTS_URL is set)");
    }
    return;
  }
  if (!deps.url || !deps.secret) {
    if (!skippedLogged) {
      skippedLogged = true;
      deps.log.info("skipped: CONTENT_SYNC_URL or HUB_SYNC_SECRET is not set");
    }
    return;
  }
  try {
    // A failed query throws into the catch below: nothing is sent.
    const source = await deps.loadRows();
    if (!source.contentAppExists) {
      deps.log.warn({}, "the content app is not registered; not pushing");
      return;
    }
    const skipped = { count: 0 };
    const staff = selectContentStaff(source.rows, skipped);
    if (skipped.count > 0) {
      deps.log.warn({ skipped: skipped.count }, "skipped staff whose email the api would reject (too long or malformed)");
    }
    // An empty list is sent WITH allowEmpty only because the query succeeded
    // and the content app exists: otherwise revoking the last person would
    // never reach the api.
    if (staff.length > MAX_STAFF) {
      deps.log.warn({ count: staff.length }, `more than ${MAX_STAFF} staff; not pushing`);
      return;
    }
    const { body, signature } = buildPush(staff, deps.secret, Math.floor(deps.now() / 1000));
    const res = await deps.fetchFn(deps.url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature": signature },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 204) {
      deps.log.info(`pushed ${staff.length} staff`);
    } else {
      deps.log.warn({ status: res.status }, "api rejected the staff push");
    }
  } catch (err) {
    deps.log.warn({ err: err instanceof Error ? err.message : String(err) }, "staff push failed");
  }
}

// Pushes are serialised and coalesced: a change arriving mid-push triggers one
// more push afterwards, so a slow older list can never land after a newer one.
let running: Promise<void> | null = null;
let rerun = false;

export function pushContentStaff(deps: SyncDeps = defaultDeps()): Promise<void> {
  if (running) {
    rerun = true;
    return running;
  }
  running = (async () => {
    try {
      do {
        rerun = false;
        await pushOnce(deps);
      } while (rerun);
    } finally {
      running = null;
    }
  })();
  return running;
}

// Fire-and-forget hook for call sites after a users / access change.
export function notifyStaffChanged(): void {
  void pushContentStaff();
}

export function startContentStaffSync(): void {
  notifyStaffChanged();
  setInterval(notifyStaffChanged, SYNC_INTERVAL_MS).unref();
}
