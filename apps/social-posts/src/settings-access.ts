// Which settings are the technical setup. Keys, tokens and the ids and
// addresses that say which account or host a key is used against can only be
// changed by a hub administrator: anyone else could point a saved key at their
// own account, or swap in one of theirs. Everything else in Settings stays open
// to everyone with the app: the house voice, default post time and timezone,
// the Grace Notes schedule, which Breeze calendars come in and who owns them.
//
// None of these values is ever sent back out (settings.ts getSettingsView
// returns flags and a short hint for the keys).
import { Pool } from "pg";
import { cleanSubdomain } from "./breeze";
import { getSetting } from "./settings";
import { cleanApiUrl } from "./site-issues";

type Kind = "secret" | "setup";

/** Request field -> [settings key, kind]. */
export const TECHNICAL_FIELDS: Record<string, [string, Kind]> = {
  anthropicKey: ["anthropic_api_key", "secret"],
  mailchimpKey: ["mailchimp_api_key", "secret"],
  metricoolToken: ["metricool_token", "secret"],
  r2AccessKeyId: ["r2_access_key_id", "secret"],
  r2SecretAccessKey: ["r2_secret_access_key", "secret"],
  buzzsproutToken: ["buzzsprout_api_token", "secret"],
  youtubeClientSecret: ["youtube_client_secret", "secret"],
  resendKey: ["resend_api_key", "secret"],
  breezeKey: ["breeze_api_key", "secret"],
  siteApiKey: ["site_api_key", "secret"],
  mailchimpServer: ["mailchimp_server", "setup"],
  metricoolUserId: ["metricool_user_id", "setup"],
  metricoolBlogId: ["metricool_blog_id", "setup"],
  r2AccountId: ["r2_account_id", "setup"],
  r2Bucket: ["r2_bucket", "setup"],
  r2PublicBaseUrl: ["r2_public_base_url", "setup"],
  buzzsproutPodcastId: ["buzzsprout_podcast_id", "setup"],
  buzzsproutPodcastName: ["buzzsprout_podcast_name", "setup"],
  youtubeClientId: ["youtube_client_id", "setup"],
  mailFrom: ["mail_from", "setup"],
  publicBaseUrl: ["public_base_url", "setup"],
  breezeSubdomain: ["breeze_subdomain", "setup"],
  siteApiUrl: ["site_api_url", "setup"],
};

export const TECHNICAL_ONLY_ERROR =
  "Keys and connections can only be changed by a hub administrator. Ask whoever manages GRMC Apps.";

// The same tidying the save does, so "unchanged" means what would be stored.
function normalized(field: string, raw: string): string {
  if (field === "publicBaseUrl") return raw.replace(/\/+$/, "");
  if (field === "breezeSubdomain") return cleanSubdomain(raw) ?? raw;
  if (field === "siteApiUrl") { try { return cleanApiUrl(raw); } catch { return raw; } }
  return raw;
}

/**
 * Whether saving this request would change any of the technical setup. A blank
 * field never does (blank means "keep what's saved"). A key or token always
 * does. An id or address does only if it differs from what is stored, so a page
 * that sends back the values it was shown can still save the everyday settings.
 */
export async function changesTechnicalSetup(pool: Pool, body: Record<string, unknown>): Promise<boolean> {
  for (const [field, [key, kind]] of Object.entries(TECHNICAL_FIELDS)) {
    const raw = body[field];
    if (raw === undefined || raw === null) continue;
    const value = String(raw).trim();
    if (!value) continue;
    if (kind === "secret") return true;
    if (normalized(field, value) !== (await getSetting(pool, key))) return true;
  }
  return false;
}
