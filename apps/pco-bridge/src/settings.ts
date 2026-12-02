import { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;

export async function getSetting(db: Db, key: string): Promise<string> {
  const r = await db.query("SELECT value FROM settings WHERE key = $1", [key]);
  return r.rows[0] ? r.rows[0].value : "";
}

export async function setSetting(db: Db, key: string, value: string): Promise<void> {
  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, value]
  );
}

// The subdomain becomes a hostname, so anything else could send the key elsewhere.
export function cleanSubdomain(raw: string): string | null {
  const v = (raw || "").trim().toLowerCase();
  return /^[a-z0-9-]+$/.test(v) ? v : null;
}

export interface BridgeConfig {
  breeze: { subdomain: string; apiKey: string } | null;
  pco: { appId: string; secret: string } | null;
  timezone: string;
  horizonMonths: number;
}

export const DEFAULT_TIMEZONE = "America/New_York";
export const DEFAULT_HORIZON = 12;

function clampHorizon(raw: string): number {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return DEFAULT_HORIZON;
  return Math.min(24, Math.max(1, n));
}

export async function loadConfig(db: Db): Promise<BridgeConfig> {
  const subdomain = cleanSubdomain(await getSetting(db, "breeze_subdomain"));
  const apiKey = (await getSetting(db, "breeze_api_key")).trim();
  const appId = (await getSetting(db, "pco_app_id")).trim();
  const secret = (await getSetting(db, "pco_secret")).trim();
  return {
    breeze: subdomain && apiKey ? { subdomain, apiKey } : null,
    pco: appId && secret ? { appId, secret } : null,
    timezone: (await getSetting(db, "timezone")) || DEFAULT_TIMEZONE,
    horizonMonths: clampHorizon(await getSetting(db, "horizon_months")),
  };
}

export interface SettingsView {
  hasBreeze: boolean;
  breezeSubdomain: string;
  hasPco: boolean;
  pcoAppIdHint: string;
  timezone: string;
  horizonMonths: number;
}

// Never returns a key or secret: only flags and a short hint.
export async function getSettingsView(db: Db): Promise<SettingsView> {
  const c = await loadConfig(db);
  const appId = (await getSetting(db, "pco_app_id")).trim();
  return {
    hasBreeze: !!c.breeze,
    breezeSubdomain: await getSetting(db, "breeze_subdomain"),
    hasPco: !!c.pco,
    pcoAppIdHint: appId ? appId.slice(0, 6) + "…" : "",
    timezone: c.timezone,
    horizonMonths: c.horizonMonths,
  };
}
