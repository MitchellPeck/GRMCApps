// RFC 5545 calendar file for PCO's iCal import. Timed events are written in UTC so
// no VTIMEZONE block is needed; all-day events are plain dates.
import type { EventSnapshot } from "./types";
import { localToUtc } from "./time";

export type IcsItem = EventSnapshot & { instanceId: string };

export function eventUid(instanceId: string): string {
  return `breeze-${instanceId}@pco-bridge.grmc.app`;
}

function esc(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

function utcStamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// Lines over 75 octets are folded with CRLF + space, never splitting a UTF-8 character.
function fold(line: string): string {
  const out: string[] = [];
  let cur = "";
  let bytes = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch);
    const limit = out.length === 0 ? 75 : 74; // continuation lines start with a space
    if (bytes + b > limit) {
      out.push(cur);
      cur = "";
      bytes = 0;
    }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join("\r\n ");
}

function eventLines(e: IcsItem, tz: string, stamp: string): string[] {
  const lines = ["BEGIN:VEVENT", `UID:${eventUid(e.instanceId)}`, `DTSTAMP:${stamp}`, `SUMMARY:${esc(e.name)}`];
  if (e.allDay) {
    const first = e.startLocal.slice(0, 10);
    const last = e.endLocal && e.endLocal.slice(0, 10) > first ? e.endLocal.slice(0, 10) : first;
    lines.push(`DTSTART;VALUE=DATE:${first.replace(/-/g, "")}`, `DTEND;VALUE=DATE:${nextDay(last).replace(/-/g, "")}`);
  } else {
    const start = localToUtc(e.startLocal, tz);
    let end = e.endLocal ? localToUtc(e.endLocal, tz) : null;
    if (!end || end <= start) end = new Date(start.getTime() + 60 * 60 * 1000);
    lines.push(`DTSTART:${utcStamp(start)}`, `DTEND:${utcStamp(end)}`);
  }
  if (e.location.trim()) lines.push(`LOCATION:${esc(e.location.trim())}`);
  lines.push("END:VEVENT");
  return lines;
}

export function buildIcs(items: IcsItem[], tz: string, now: Date = new Date()): string {
  const stamp = utcStamp(now);
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//GRMC//Breeze to PCO//EN", "CALSCALE:GREGORIAN"];
  for (const e of items) lines.push(...eventLines(e, tz, stamp));
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}
