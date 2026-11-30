import { createHmac } from "node:crypto";

// Pushes the list of people granted the `content` app to the GRMC Online api
// (POST /hub/staff), which uses it to decide who may sign in to the content
// admin. The hub's own `is_admin` ("manages users") is never copied: it does
// not imply content access.

export const CONTENT_APP_SLUG = "content";
export const MAX_STAFF = 2000;
const REQUEST_TIMEOUT_MS = 10_000;
export const SYNC_INTERVAL_MS = 60 * 60 * 1000;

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
// omitted when blank.
export function selectContentStaff(rows: StaffRow[]): StaffEntry[] {
  const seen = new Set<string>();
  const out: StaffEntry[] = [];
  for (const r of rows) {
    if (!r.active || !r.has_content) continue;
    const email = r.email.trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    const name = (r.name ?? "").trim();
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
  const body = JSON.stringify({ staff });
  return { body, signature: signBody(secret, nowSeconds, body) };
}

export interface SyncLog {
  info(msg: string): void;
  warn(obj: unknown, msg: string): void;
}

export interface SyncDeps {
  url: string | undefined;
  secret: string | undefined;
  loadRows: () => Promise<StaffRow[]>;
  fetchFn: typeof fetch;
  now: () => number; // ms
  log: SyncLog;
}

async function defaultRows(): Promise<StaffRow[]> {
  const { pool } = await import("../db");
  const r = await pool.query<StaffRow>(
    `SELECT u.email, u.name, u.active,
            EXISTS (
              SELECT 1 FROM user_app_access ua JOIN apps a ON a.id = ua.app_id
               WHERE ua.user_id = u.id AND a.slug = $1
            ) AS has_content
       FROM users u`,
    [CONTENT_APP_SLUG]
  );
  return r.rows;
}

function defaultDeps(): SyncDeps {
  return {
    url: process.env.CONTENT_SYNC_URL?.trim() || undefined,
    secret: process.env.HUB_SYNC_SECRET || undefined,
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
  if (!deps.url || !deps.secret) {
    if (!skippedLogged) {
      skippedLogged = true;
      deps.log.info("skipped: CONTENT_SYNC_URL or HUB_SYNC_SECRET is not set");
    }
    return;
  }
  try {
    const staff = selectContentStaff(await deps.loadRows());
    // Never send allowEmpty automatically: an empty list (a bug, a bad
    // revoke-all) would lock everyone out of the content admin. Clearing the
    // last person must be done deliberately on the api side.
    if (staff.length === 0) {
      deps.log.warn({}, "no active user has content access; not pushing an empty list");
      return;
    }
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
