// Read-only Breeze client. Started from apps/social-posts/src/breeze.ts.
import type { BreezeEvent, BreezeForm, FetchFn } from "./types";

export interface BreezeCfg { subdomain: string; apiKey: string }

// Errors name the status only: the key must never reach a log or the page.
export async function get(cfg: BreezeCfg, path: string, fetchFn: FetchFn): Promise<any> {
  let res: Response;
  try {
    res = await fetchFn(`https://${cfg.subdomain}.breezechms.com${path}`, {
      headers: { "Api-Key": cfg.apiKey },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    // fetch's own errors can quote the header value, i.e. the key.
    throw new Error("Couldn't reach Breeze");
  }
  if (res.status !== 200) throw new Error(`Breeze returned ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new Error("Breeze returned an unexpected reply");
  }
}

// Breeze can answer 200 with an error object; that must not read as "nothing there".
function asArray(v: any): any[] {
  if (!Array.isArray(v)) throw new Error("Breeze returned an unexpected reply");
  return v;
}

export async function listCalendars(cfg: BreezeCfg, fetchFn: FetchFn = fetch): Promise<Array<{ id: string; name: string }>> {
  return asArray(await get(cfg, "/api/events/calendars/list", fetchFn))
    .map((r) => ({ id: String(r.id), name: String(r.name ?? "") }));
}

const STAMP = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/;

// Breeze sends local wall-clock text with no zone, so it is sliced, not parsed.
function localStamp(raw: unknown): string | null {
  const m = STAMP.exec(String(raw ?? ""));
  return m ? `${m[1]} ${m[2]}` : null;
}

function locationIds(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map((x: any) => String(x?.id ?? "")).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function parseEvent(raw: any): BreezeEvent {
  const start = localStamp(raw.start_datetime);
  // A row we can't date is an error, not a skip: dropping it would read as the event being removed.
  if (!start) throw new Error("Breeze returned an event without a date we can read");
  const allDay = String(raw.details?.input_all_day ?? "0") === "1";
  return {
    instanceId: String(raw.id),
    seriesId: String(raw.event_id),
    calendarId: String(raw.category_id),
    name: String(raw.name ?? "").trim(),
    startLocal: allDay ? `${start.slice(0, 10)} 00:00` : start,
    endLocal: localStamp(raw.end_datetime),
    allDay,
    locationIds: locationIds(raw.details?.location_ids_json),
  };
}

export async function listEvents(
  cfg: BreezeCfg, calendarId: string, from: string, to: string, fetchFn: FetchFn = fetch
): Promise<BreezeEvent[]> {
  const q = new URLSearchParams({ start: from, end: to, category_id: calendarId, details: "1", limit: "500" });
  const rows = asArray(await get(cfg, `/api/events?${q}`, fetchFn));
  // Hitting the limit means the reply may be cut off, which would look like removals.
  if (rows.length >= 500) throw new Error("A Breeze calendar has too many events in this window to read safely");
  return rows.map(parseEvent);
}

export async function listForms(cfg: BreezeCfg, fetchFn: FetchFn = fetch): Promise<BreezeForm[]> {
  return asArray(await get(cfg, "/api/forms/list_forms?is_archived=0", fetchFn)).map((r) => ({
    formId: String(r.id),
    name: String(r.name ?? "").trim(),
    slug: String(r.url_slug ?? ""),
    createdOn: String(r.created_on ?? "").slice(0, 10),
  }));
}

export function breezeFormUrl(subdomain: string, slug: string): string {
  return `https://${subdomain}.breezechms.com/form/${encodeURIComponent(slug)}`;
}
