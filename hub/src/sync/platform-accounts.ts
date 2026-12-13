import { isValidEmail, normalizeEmail } from "../users/email";

// The hub reads who may open its apps from the GRMC Online platform
// (GET /service/hub/accounts, a service credential) instead of keeping its own
// list. Every minute the answer is written into `users` and `user_app_access`,
// so sign-in, /auth/verify and the apps' identity headers work exactly as
// before, and the hub keeps running on its last copy when the api is down.
//
// Unset PLATFORM_ACCOUNTS_URL or PLATFORM_ACCOUNTS_TOKEN and the hub's own
// tables are the list again, as they stood at the last pull.

export const PULL_INTERVAL_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
export const MAX_ACCOUNTS = 5000;
const MAX_NAME = 200;

// Which app each platform permission opens. `hub.admin` is the Administrator
// tick. Apps not listed here (Who Am I, Website Previews, the content admin's
// link) are not the platform's to say: their ticks are left as they are.
export const PERMISSION_APP_SLUG: Readonly<Record<string, string>> = {
  "hub.expenses": "expenses",
  "hub.approvals": "approvals",
  "hub.minutes": "meeting-minutes",
  "hub.signage": "narthex-tv",
  "hub.social": "social-posts",
  "hub.bridge": "pco-bridge",
};
export const HUB_ADMIN = "hub.admin";
export const MANAGED_SLUGS: readonly string[] = Object.values(PERMISSION_APP_SLUG);

export interface PlatformAccount {
  email: string;
  name: string;
  isAdmin: boolean;
  // Slugs of the managed apps this person may open.
  slugs: string[];
}

export type ParsedAnswer =
  | { ok: true; accounts: PlatformAccount[] }
  | { ok: false; reason: string };

// Pure. Anything that isn't a whole, sensible list is refused, and a refused
// answer changes nothing: no accounts, nobody who administers the hub, a
// malformed entry, or two entries with one address. The reason never holds an
// address.
export function parseAnswer(body: unknown): ParsedAnswer {
  if (typeof body !== "object" || body === null) return { ok: false, reason: "not an object" };
  const list = (body as { accounts?: unknown }).accounts;
  if (!Array.isArray(list)) return { ok: false, reason: "no accounts list" };
  if (list.length === 0) return { ok: false, reason: "an empty list" };
  if (list.length > MAX_ACCOUNTS) return { ok: false, reason: "too many accounts" };

  const seen = new Set<string>();
  const accounts: PlatformAccount[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) return { ok: false, reason: "a malformed account" };
    const { email, name, hub } = item as { email?: unknown; name?: unknown; hub?: unknown };
    if (typeof email !== "string" || !isValidEmail(email)) {
      return { ok: false, reason: "an account without a valid address" };
    }
    if (!Array.isArray(hub) || hub.some((p) => typeof p !== "string")) {
      return { ok: false, reason: "an account without its permissions" };
    }
    const normalized = normalizeEmail(email);
    if (seen.has(normalized)) return { ok: false, reason: "one address listed twice" };
    seen.add(normalized);
    const held = hub as string[];
    accounts.push({
      email: normalized,
      name: (typeof name === "string" ? name : "").trim().slice(0, MAX_NAME).trim(),
      isAdmin: held.includes(HUB_ADMIN),
      // Permissions this hub doesn't know are ignored, not an error: the
      // platform may gain one before the hub does.
      slugs: held.flatMap((p) => (PERMISSION_APP_SLUG[p] ? [PERMISSION_APP_SLUG[p]] : [])),
    });
  }
  if (!accounts.some((a) => a.isAdmin)) return { ok: false, reason: "nobody administers the hub" };
  return { ok: true, accounts };
}

// The slice of `pg` the pull needs, so tests can stand in for it.
export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

export interface ApplyCounts {
  listed: number;
  created: number;
  disabled: number;
}

// Writes one parsed answer, inside the transaction the caller opened.
//  - Everyone listed has an active account; a name the platform gives replaces
//    the hub's; Administrator and the managed apps' ticks become exactly what
//    is listed.
//  - Everyone else is disabled (never deleted: their sign-in binding and
//    history stay) and loses Administrator and the managed apps' ticks.
//  - Ticks for apps the platform doesn't speak about are never touched.
export async function applyAccounts(db: Queryable, accounts: PlatformAccount[]): Promise<ApplyCounts> {
  const emails = accounts.map((a) => a.email);
  const names = accounts.map((a) => a.name);
  const admins = accounts.map((a) => a.isAdmin);

  const created = await db.query(
    `INSERT INTO users (email, name, is_admin, active)
     SELECT l.email, NULLIF(l.name, ''), l.is_admin, true
       FROM unnest($1::text[], $2::text[], $3::boolean[]) AS l(email, name, is_admin)
      WHERE NOT EXISTS (SELECT 1 FROM users u WHERE lower(u.email) = l.email)
     RETURNING id`,
    [emails, names, admins]
  );
  await db.query(
    `UPDATE users u
        SET active = true,
            is_admin = l.is_admin,
            name = COALESCE(NULLIF(l.name, ''), u.name)
       FROM unnest($1::text[], $2::text[], $3::boolean[]) AS l(email, name, is_admin)
      WHERE lower(u.email) = l.email
        AND (u.active IS DISTINCT FROM true OR u.is_admin IS DISTINCT FROM l.is_admin
             OR u.name IS DISTINCT FROM COALESCE(NULLIF(l.name, ''), u.name))`,
    [emails, names, admins]
  );
  const disabled = await db.query(
    `UPDATE users SET active = false, is_admin = false
      WHERE lower(email) <> ALL($1::text[]) AND (active OR is_admin)
     RETURNING id`,
    [emails]
  );

  // One row per (address, app) that should be ticked.
  const pairEmails: string[] = [];
  const pairSlugs: string[] = [];
  for (const a of accounts) {
    for (const slug of a.slugs) {
      pairEmails.push(a.email);
      pairSlugs.push(slug);
    }
  }
  await db.query(
    `DELETE FROM user_app_access ua
      USING users u, apps a
      WHERE ua.user_id = u.id AND ua.app_id = a.id
        AND a.slug = ANY($1::text[])
        AND NOT EXISTS (
          SELECT 1 FROM unnest($2::text[], $3::text[]) AS w(email, slug)
           WHERE w.email = lower(u.email) AND w.slug = a.slug)`,
    [MANAGED_SLUGS, pairEmails, pairSlugs]
  );
  await db.query(
    `INSERT INTO user_app_access (user_id, app_id)
     SELECT u.id, a.id
       FROM unnest($1::text[], $2::text[]) AS w(email, slug)
       JOIN users u ON lower(u.email) = w.email
       JOIN apps a ON a.slug = w.slug
     ON CONFLICT DO NOTHING`,
    [pairEmails, pairSlugs]
  );
  return {
    listed: accounts.length,
    created: created.rowCount ?? 0,
    disabled: disabled.rowCount ?? 0,
  };
}

export interface PullLog {
  info(msg: string): void;
  warn(obj: unknown, msg: string): void;
}

export interface PullDeps {
  url: string | undefined;
  token: string | undefined;
  fetchFn: typeof fetch;
  // Runs `work` in one transaction: all of an answer is written, or none.
  transaction: <T>(work: (db: Queryable) => Promise<T>) => Promise<T>;
  log: PullLog;
}

export type PullResult = "off" | "applied" | "unchanged";

// Whether the platform is the list. Read by the Users screen (read-only then)
// and by the content-staff push (which stops: the hub's list is now a copy).
export function pullConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.PLATFORM_ACCOUNTS_URL?.trim() && env.PLATFORM_ACCOUNTS_TOKEN?.trim());
}

// One pull. Only a 200 whose body is a whole, sensible list is written; every
// other outcome (no answer, 401, 403, 503, bad JSON, an empty list) leaves the
// hub's tables exactly as they were. The token is never logged.
export async function pullOnce(deps: PullDeps): Promise<PullResult> {
  if (!deps.url || !deps.token) return "off";
  try {
    const res = await deps.fetchFn(deps.url, {
      headers: { authorization: `Bearer ${deps.token}`, accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status !== 200) {
      deps.log.warn({ status: res.status }, "the platform didn't answer with the accounts; nothing changed");
      return "unchanged";
    }
    const parsed = parseAnswer(await res.json());
    if (!parsed.ok) {
      deps.log.warn({ reason: parsed.reason }, "the platform's answer was refused; nothing changed");
      return "unchanged";
    }
    const counts = await deps.transaction((db) => applyAccounts(db, parsed.accounts));
    if (counts.created > 0 || counts.disabled > 0) {
      deps.log.info(
        `accounts: ${counts.listed} listed, ${counts.created} added, ${counts.disabled} disabled`
      );
    }
    return "applied";
  } catch (err) {
    deps.log.warn(
      { err: err instanceof Error ? err.name : "unknown" },
      "the accounts pull failed; nothing changed"
    );
    return "unchanged";
  }
}

function defaultDeps(): PullDeps {
  return {
    url: process.env.PLATFORM_ACCOUNTS_URL?.trim() || undefined,
    token: process.env.PLATFORM_ACCOUNTS_TOKEN?.trim() || undefined,
    fetchFn: fetch,
    transaction: async (work) => {
      const { pool } = await import("../db");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await work(client as unknown as Queryable);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    log: {
      info: (m) => console.log(`[accounts-pull] ${m}`),
      warn: (o, m) => console.warn(`[accounts-pull] ${m}`, o),
    },
  };
}

// One pull at a time: a slow one is never overtaken by the next minute's.
let running = false;

export function startPlatformAccountsPull(): void {
  if (!pullConfigured()) {
    console.log("[accounts-pull] off: PLATFORM_ACCOUNTS_URL or PLATFORM_ACCOUNTS_TOKEN is not set");
    return;
  }
  const tick = () => {
    if (running) return;
    running = true;
    void pullOnce(defaultDeps()).finally(() => {
      running = false;
    });
  };
  tick();
  setInterval(tick, PULL_INTERVAL_MS).unref();
}
