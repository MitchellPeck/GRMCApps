import { Pool, PoolClient } from "pg";
import { DEFAULT_VOICE } from "./pipeline/drafting-seed";
import { loadSchedule } from "./gracenotes/clock";

export async function getSetting(pool: Pool | PoolClient, key: string): Promise<string> {
  const r = await pool.query("SELECT value FROM settings WHERE key = $1", [key]);
  return r.rows[0] ? r.rows[0].value : "";
}

export async function setSetting(pool: Pool, key: string, value: string): Promise<void> {
  await pool.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, value]
  );
}

export interface SettingsView {
  anthropicKeyHint: string;
  hasAnthropicKey: boolean;
  mailchimpServer: string;
  hasMailchimp: boolean;
  /** The church website's api (Grace Notes issues): its address, and whether address and key are both set. */
  siteApiUrl: string;
  hasSiteApi: boolean;
  hasMetricool: boolean;
  metricoolUserId: string;
  metricoolBlogId: string;
  defaultPostTime: string;
  defaultTimezone: string;
  hasR2: boolean;
  hasBuzzsprout: boolean;
  buzzsproutPodcastId: string;
  buzzsproutPodcastName: string;
  hasYoutubeClient: boolean;
  youtubeChannel: string;
  houseVoice: string;
  hasResend: boolean;
  mailFrom: string;
  publicBaseUrl: string;
  gnSendDow: number;
  gnCreateAt: string;
  gnRemindAt: string;
  gnDeadlineAt: string;
  hasBreeze: boolean;
  breezeSubdomain: string;
  breezeCalendars: string[];
  breezeDefaultOwner: string;
  /** ISO time of the last sync ("" if never), and the calendar ids it couldn't read. */
  breezeLastSync: string;
  breezeLastSyncFailed: string[];
  /** Calendar names as last seen when ticking, so a warning can name them while Breeze is down. */
  breezeCalendarNames: Record<string, string>;
}

// Mirrors Code.gs getSettings(): never returns full keys, only a hint + flags.
export async function getSettingsView(pool: Pool): Promise<SettingsView> {
  const ak = await getSetting(pool, "anthropic_api_key");
  const mk = await getSetting(pool, "mailchimp_api_key");
  const server = await getSetting(pool, "mailchimp_server");
  const siteUrl = await getSetting(pool, "site_api_url");
  const mcToken = await getSetting(pool, "metricool_token");
  const mcUser = await getSetting(pool, "metricool_user_id");
  const r2Key = await getSetting(pool, "r2_access_key_id");
  const r2Bucket = await getSetting(pool, "r2_bucket");
  const bzToken = await getSetting(pool, "buzzsprout_api_token");
  const bzPodcast = await getSetting(pool, "buzzsprout_podcast_id");
  const sched = await loadSchedule(pool);
  const breezeSub = await getSetting(pool, "breeze_subdomain");
  let breezeCalendars: string[] = [];
  try {
    const v = JSON.parse((await getSetting(pool, "breeze_calendars")) || "[]");
    if (Array.isArray(v)) breezeCalendars = v.filter((x) => typeof x === "string");
  } catch { /* bad JSON reads as none ticked */ }
  let breezeLastSyncFailed: string[] = [];
  try {
    const v = JSON.parse((await getSetting(pool, "breeze_last_sync_failed")) || "[]");
    if (Array.isArray(v)) breezeLastSyncFailed = v.filter((x) => typeof x === "string");
  } catch { /* unreadable reads as none failed */ }
  const breezeCalendarNames: Record<string, string> = {};
  try {
    const v = JSON.parse((await getSetting(pool, "breeze_calendar_names")) || "{}");
    if (v && typeof v === "object" && !Array.isArray(v))
      for (const [k, n] of Object.entries(v)) if (typeof n === "string") breezeCalendarNames[k] = n;
  } catch { /* unreadable reads as no names */ }
  return {
    anthropicKeyHint: ak ? ak.substring(0, 10) + "..." : "",
    hasAnthropicKey: ak.length > 0,
    mailchimpServer: server,
    hasMailchimp: !!(mk && server),
    siteApiUrl: siteUrl,
    hasSiteApi: !!(siteUrl && (await getSetting(pool, "site_api_key"))),
    hasMetricool: !!(mcToken && mcUser),
    metricoolUserId: mcUser,
    metricoolBlogId: await getSetting(pool, "metricool_blog_id"),
    defaultPostTime: (await getSetting(pool, "default_post_time")) || "09:00",
    defaultTimezone: (await getSetting(pool, "default_timezone")) || "America/New_York",
    hasR2: !!(r2Key && r2Bucket),
    // The token itself never leaves the server, same as every other key here.
    hasBuzzsprout: !!(bzToken && bzPodcast),
    buzzsproutPodcastId: bzPodcast,
    buzzsproutPodcastName: await getSetting(pool, "buzzsprout_podcast_name"),
    hasYoutubeClient: !!((await getSetting(pool, "youtube_client_id")) && (await getSetting(pool, "youtube_client_secret"))),
    // Empty until someone signs in; the refresh token itself never leaves the server.
    youtubeChannel: (await getSetting(pool, "youtube_refresh_token")) ? await getSetting(pool, "youtube_channel_title") || "your channel" : "",
    houseVoice: (await getSetting(pool, "house_voice")) || DEFAULT_VOICE,
    hasResend: !!(await getSetting(pool, "resend_api_key")),
    mailFrom: await getSetting(pool, "mail_from"),
    publicBaseUrl: await getSetting(pool, "public_base_url"),
    gnSendDow: sched.sendDow,
    gnCreateAt: sched.createAt,
    gnRemindAt: sched.remindAt,
    gnDeadlineAt: sched.deadlineAt,
    hasBreeze: !!(breezeSub && (await getSetting(pool, "breeze_api_key"))),
    breezeSubdomain: breezeSub,
    breezeCalendars,
    breezeDefaultOwner: await getSetting(pool, "breeze_default_owner"),
    breezeLastSync: await getSetting(pool, "breeze_last_sync"),
    breezeLastSyncFailed,
    breezeCalendarNames,
  };
}
