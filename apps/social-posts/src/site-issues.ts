// Grace Notes issues on the church website (GRMC-Online), read through its
// api with a key: the newest issues, and one issue's words as text. Issues are
// written and sent there now, so a post drafted before Wednesday's send reads
// the issue as it stands. The website only ever answers the public edition:
// members-only sections (the prayer list) never reach this app.
//
// The key and an answer's body never go into an error message or a log.
import { Pool } from "pg";
import { getSetting } from "./settings";
import { DEFAULT_TZ, formatMonthDayYear } from "./dates";
import { cutoffDate } from "./pipeline/drafting";

export type FetchFn = typeof fetch;

export interface SiteIssue {
  id: string; title: string;
  /** YYYY-MM-DD: the Wednesday it's for. */
  issueDate: string;
  /** draft, scheduled, sending, sent or failed. */
  status: string;
  /** When it went out or is scheduled to; null for one that's neither. */
  goesOutAt: string | null;
  /** The website's Grace Notes page. */
  url: string;
  isDraft: boolean; dateLine: string;
}

export const NOT_CONNECTED = "The church website isn't connected. Go to Settings.";
const TIMEOUT_MS = 10000;
const MAX_TEXT = 8000;

/** An api address as it's stored: https:// unless a scheme is given, no trailing slash. "" stays "". */
export function cleanApiUrl(raw: string): string {
  const s = (raw || "").trim();
  if (!s) return "";
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : "https://" + s;
  let u: URL;
  try { u = new URL(withScheme); } catch { throw new Error("That isn't a web address."); }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || !u.hostname || /\s/.test(s)) throw new Error("That isn't a web address.");
  // The setup guide's check is the full route; pasted whole, keep only the api's own address.
  return (u.origin + u.pathname).replace(/\/+$/, "").replace(/\/social-posts\/grace-notes$/, "");
}

// Not out yet: a draft, a send that failed (it's back in the writer's hands), or one scheduled
// for later. The Wednesday post is usually drafted while the issue waits for 6 PM, and Claude
// must not write as though it has arrived.
const isDraftStatus = (status: string): boolean => status === "draft" || status === "failed" || status === "scheduled";

/** One honest line about which issue this is and where it stands, e.g. "Issue Dec 9, 2026 · draft". */
export function siteDateLine(i: { issueDate: string; status: string; goesOutAt: string | null }, tz: string = DEFAULT_TZ): string {
  const parts: string[] = [];
  if (i.issueDate) parts.push("Issue " + formatMonthDayYear(i.issueDate, tz));
  const when = formatMonthDayYear(i.goesOutAt || "", tz);
  if (i.status === "sent" || i.status === "sending") parts.push(when ? "sent " + when : "sent");
  else if (i.status === "scheduled") parts.push(when ? "scheduled to send " + when : "scheduled");
  else parts.push("draft");
  return parts.join(" · ");
}

/**
 * The issue a post should draft from: the newest dated on or before the Sunday
 * after the post, else the newest there is. `issues` is newest first.
 */
export function pickSiteIssue(issues: SiteIssue[], postDate: string | null): SiteIssue | null {
  if (!issues.length) return null;
  const day = cutoffDate("followingSunday", postDate);
  if (!day) return issues[0];
  return issues.find((i) => i.issueDate <= day) || issues[0];
}

class NotAnIssue extends Error {}

async function ask(pool: Pool, path: string, fetchFn: FetchFn, gone?: string): Promise<{ body: any; tz: string }> {
  const url = await getSetting(pool, "site_api_url");
  const key = await getSetting(pool, "site_api_key");
  if (!url || !key) throw new Error(NOT_CONNECTED);
  let res: Response;
  try {
    res = await fetchFn(url.replace(/\/+$/, "") + path, { headers: { Authorization: "Bearer " + key }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new Error("The church website didn't answer.");
  }
  if (res.status === 404 && gone) throw new Error(gone);
  if (!res.ok) throw new Error(`The church website answered ${res.status}.`);
  const body: any = await res.json().catch(() => null);
  if (!body || typeof body !== "object") throw new Error(`The church website answered ${res.status}, but not with an issue.`);
  return { body, tz: (await getSetting(pool, "default_timezone")) || DEFAULT_TZ };
}

function toIssue(r: any, tz: string): SiteIssue {
  if (!r || typeof r !== "object" || typeof r.id !== "string" || !r.id || typeof r.issueDate !== "string") throw new NotAnIssue();
  const base = {
    id: r.id, title: String(r.title || "Grace Notes"), issueDate: r.issueDate.slice(0, 10), status: String(r.status || "draft"),
    goesOutAt: typeof r.goesOutAt === "string" ? r.goesOutAt : null, url: typeof r.url === "string" ? r.url : "",
  };
  return { ...base, isDraft: isDraftStatus(base.status), dateLine: siteDateLine(base, tz) };
}

// A body of the wrong shape is the same failure as one that isn't JSON.
function shaped<T>(status: number, read: () => T): T {
  try { return read(); } catch (e) {
    if (e instanceof NotAnIssue) throw new Error(`The church website answered ${status}, but not with an issue.`);
    throw e;
  }
}

/** The website's newest issues (never a canceled one), newest first. */
export async function listSiteIssues(pool: Pool, fetchFn: FetchFn = fetch): Promise<SiteIssue[]> {
  const { body, tz } = await ask(pool, "/social-posts/grace-notes", fetchFn);
  return shaped(200, () => {
    if (!Array.isArray(body.issues)) throw new NotAnIssue();
    return body.issues.map((r: any) => toIssue(r, tz));
  });
}

/** One issue and its public words, trimmed to what a draft needs. */
export async function getSiteIssueText(pool: Pool, id: string, fetchFn: FetchFn = fetch): Promise<{ issue: SiteIssue; text: string }> {
  const { body, tz } = await ask(pool, "/social-posts/grace-notes/" + encodeURIComponent(id), fetchFn, "That issue is gone from the church website.");
  return shaped(200, () => {
    if (typeof body.issue?.text !== "string") throw new NotAnIssue();
    return { issue: toIssue(body.issue, tz), text: body.issue.text.slice(0, MAX_TEXT) };
  });
}
