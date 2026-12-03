// Read-only Planning Center client (GET only).
import type { FetchFn, PcoCalendar, PcoInstance, PcoSignup } from "./types";
import { localToUtc, utcToLocal } from "./time";

export interface PcoCfg { appId: string; secret: string }
export interface PcoDeps { fetchFn?: FetchFn; sleep?: (ms: number) => Promise<void> }

export const BASE = "https://api.planningcenteronline.com";
const MAX_PAGES = 200;
const MAX_429 = 5;

/**
 * One request, waiting out 429s (giving up after MAX_429 in a row). Errors name the status
 * only: the secret must never reach a log or the page.
 */
export async function request(
  cfg: PcoCfg, method: string, url: string, body: unknown, deps: PcoDeps
): Promise<{ status: number; body: any }> {
  const fetchFn = deps.fetchFn ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const auth = "Basic " + Buffer.from(`${cfg.appId}:${cfg.secret}`).toString("base64");
  const headers: Record<string, string> = { Authorization: auth };
  const form = body instanceof FormData; // fetch sets its own content type for a file upload
  if (body !== undefined && !form) headers["Content-Type"] = "application/json";
  for (let busy = 0; ; ) {
    let res: Response;
    try {
      res = await fetchFn(url.startsWith("http") ? url : BASE + url, {
        method, headers, body: form ? (body as FormData) : body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(form ? 60_000 : 20_000),
      });
    } catch {
      throw new Error("Couldn't reach Planning Center");
    }
    if (res.status === 429) {
      if (++busy >= MAX_429) throw new Error("Planning Center is too busy right now (rate limit)");
      const secs = parseInt(res.headers.get("Retry-After") ?? "", 10);
      await sleep((Number.isFinite(secs) ? secs : 20) * 1000);
      continue;
    }
    let parsed: any = null;
    try { parsed = res.status === 204 ? null : await res.json(); } catch { parsed = null; }
    return { status: res.status, body: parsed };
  }
}

export async function getAll(cfg: PcoCfg, firstUrl: string, deps: PcoDeps): Promise<{ data: any[]; included: any[] }> {
  const data: any[] = [];
  const included: any[] = [];
  let url: string | null = firstUrl;
  let pages = 0;
  while (url) {
    const res = await request(cfg, "GET", url, undefined, deps);
    if (res.status !== 200) throw new Error(`Planning Center returned ${res.status}`);
    const body = res.body;
    if (!body || !Array.isArray(body.data)) throw new Error("Planning Center returned an unexpected reply");
    data.push(...body.data);
    if (Array.isArray(body.included)) included.push(...body.included);
    // A chain that doesn't end would be a partial read; treat it as a failure.
    if (++pages >= MAX_PAGES) throw new Error("Planning Center returned too many pages to read safely");
    url = typeof body.links?.next === "string" ? body.links.next : null;
  }
  return { data, included };
}

export function pcoEventUrl(eventId: string): string {
  return `https://calendar.planningcenteronline.com/events/${encodeURIComponent(eventId)}`;
}
export function pcoSignupUrl(id: string): string {
  return `https://registrations.planningcenteronline.com/signups/${encodeURIComponent(id)}`;
}

export async function listPcoCalendars(cfg: PcoCfg, deps: PcoDeps = {}): Promise<PcoCalendar[]> {
  const { data } = await getAll(cfg, `${BASE}/calendar/v2/calendars?per_page=100`, deps);
  return data.map((c) => ({ id: String(c.id), name: String(c.attributes?.name ?? "") }));
}

export async function listInstances(
  cfg: PcoCfg, calendarId: string, fromDate: string, toDate: string, tz: string, deps: PcoDeps = {}
): Promise<PcoInstance[]> {
  const q = new URLSearchParams({
    include: "event", per_page: "100", order: "starts_at",
    "where[calendar_ids]": calendarId,
    "where[starts_at][gte]": localToUtc(`${fromDate} 00:00`, tz).toISOString(),
    "where[starts_at][lte]": localToUtc(`${toDate} 23:59`, tz).toISOString(),
  });
  const { data, included } = await getAll(cfg, `${BASE}/calendar/v2/event_instances?${q}`, deps);
  const names = new Map<string, string>();
  for (const x of included) if (x.type === "Event") names.set(String(x.id), String(x.attributes?.name ?? ""));
  return data
    .filter((d) => !d.attributes?.canceled)
    .map((d) => {
      const eventId = String(d.relationships?.event?.data?.id ?? "");
      const allDay = !!d.attributes?.all_day_event;
      const local = utcToLocal(String(d.attributes?.starts_at), tz);
      return {
        id: String(d.id), eventId, calendarId,
        name: (names.get(eventId) ?? String(d.attributes?.name ?? "")).trim(),
        startLocal: allDay ? `${local.slice(0, 10)} 00:00` : local,
        allDay,
        url: pcoEventUrl(eventId),
      };
    });
}

export async function listSignups(cfg: PcoCfg, deps: PcoDeps = {}): Promise<PcoSignup[]> {
  const { data } = await getAll(cfg, `${BASE}/registrations/v2/signups?filter=unarchived&per_page=100`, deps);
  return data.map((s) => ({ id: String(s.id), name: String(s.attributes?.name ?? "").trim(), url: pcoSignupUrl(String(s.id)) }));
}
