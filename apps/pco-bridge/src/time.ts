// Wall-clock helpers. Times are "YYYY-MM-DD HH:MM" in an IANA zone; no dependency.

function parts(d: Date, tz: string): Record<string, string> {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  });
  const out: Record<string, string> = {};
  for (const p of f.formatToParts(d)) out[p.type] = p.value;
  return out;
}

export function utcToLocal(iso: string, tz: string): string {
  const p = parts(new Date(iso), tz);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

function asUtcMs(local: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(local);
  if (!m) throw new Error(`bad local time: ${local}`);
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
}

// Offset of tz from UTC at instant ms, in ms.
function offsetAt(ms: number, tz: string): number {
  return asUtcMs(utcToLocal(new Date(ms).toISOString(), tz)) - ms;
}

export function localToUtc(local: string, tz: string): Date {
  const wall = asUtcMs(local);
  // Two passes settle the offset on either side of a DST change.
  let ms = wall - offsetAt(wall, tz);
  ms = wall - offsetAt(ms, tz);
  return new Date(ms);
}

export function todayLocal(tz: string, now: Date = new Date()): string {
  return utcToLocal(now.toISOString(), tz).slice(0, 10);
}

export function addMonths(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const target = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}
