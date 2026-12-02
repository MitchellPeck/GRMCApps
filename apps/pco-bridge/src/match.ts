// Pure matching of Breeze items to PCO items. Never guesses: anything not a clean
// one-to-one exact match is offered to a person ("near miss") or left alone.
import type { BreezeForm, PcoInstance, PcoSignup } from "./types";

export function normName(s: string): string {
  return s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
}

export function closeNames(a: string, b: string): boolean {
  const x = normName(a), y = normName(b);
  if (!x || !y) return false;
  if (x === y || x.includes(y) || y.includes(x)) return true;
  const tx = new Set(x.split(" ")), ty = new Set(y.split(" "));
  const inter = [...tx].filter((t) => ty.has(t)).length;
  return inter / new Set([...tx, ...ty]).size >= 0.5;
}

interface When { name: string; startLocal: string; allDay: boolean }
export interface MatchBreeze extends When {
  breezeId: string;
  pcoCalendarId: string;
  /** Name/time as sent in a file, so an edit after sending still links. */
  sent: When | null;
}
export interface MatchInput { breeze: MatchBreeze[]; pco: PcoInstance[]; notSame: Set<string> }
export interface MatchResult<C> {
  links: Array<{ breezeId: string; pcoId: string }>;
  nearMisses: Array<{ breezeId: string; candidates: C[] }>;
}

const sameWhen = (a: When, p: PcoInstance) =>
  a.allDay && p.allDay ? a.startLocal.slice(0, 10) === p.startLocal.slice(0, 10) : !a.allDay && !p.allDay && a.startLocal === p.startLocal;
const exact = (a: When, p: PcoInstance) => normName(a.name) === normName(p.name) && sameWhen(a, p);

const dayNo = (local: string) => Date.parse(`${local.slice(0, 10)}T00:00:00Z`) / 864e5;
// Same day with a close name. All-day events also allow a day either side, since how PCO
// stores an all-day date (local or UTC midnight) hasn't been seen live yet.
const nearWhen = (a: When, p: PcoInstance) => {
  if (!closeNames(a.name, p.name)) return false;
  const gap = Math.abs(dayNo(a.startLocal) - dayNo(p.startLocal));
  return gap === 0 || ((a.allDay || p.allDay) && gap <= 1);
};

export function matchEvents(input: MatchInput): MatchResult<PcoInstance> {
  const { breeze, pco, notSame } = input;
  const allowed = (b: MatchBreeze, p: PcoInstance) => p.calendarId === b.pcoCalendarId && !notSame.has(`${b.breezeId}|${p.id}`);
  const exactOf = new Map<string, PcoInstance[]>();
  const claimedBy = new Map<string, number>();
  for (const b of breeze) {
    const c = pco.filter((p) => allowed(b, p) && (exact(b, p) || (b.sent !== null && exact(b.sent, p))));
    exactOf.set(b.breezeId, c);
    for (const p of c) claimedBy.set(p.id, (claimedBy.get(p.id) ?? 0) + 1);
  }
  const links: Array<{ breezeId: string; pcoId: string }> = [];
  const nearMisses: Array<{ breezeId: string; candidates: PcoInstance[] }> = [];
  for (const b of breeze) {
    const c = exactOf.get(b.breezeId)!;
    if (c.length === 1 && claimedBy.get(c[0].id) === 1) {
      links.push({ breezeId: b.breezeId, pcoId: c[0].id });
      continue;
    }
    const near = pco.filter((p) => allowed(b, p) && (c.includes(p) || nearWhen(b, p) || (b.sent !== null && nearWhen(b.sent, p))));
    if (near.length) nearMisses.push({ breezeId: b.breezeId, candidates: near });
  }
  return { links, nearMisses };
}

export function matchForms(forms: BreezeForm[], signups: PcoSignup[], notSame: Set<string>): MatchResult<PcoSignup> {
  const allowed = (f: BreezeForm, s: PcoSignup) => !notSame.has(`${f.formId}|${s.id}`);
  const exactOf = new Map<string, PcoSignup[]>();
  const claimedBy = new Map<string, number>();
  for (const f of forms) {
    const c = signups.filter((s) => allowed(f, s) && normName(s.name) === normName(f.name));
    exactOf.set(f.formId, c);
    for (const s of c) claimedBy.set(s.id, (claimedBy.get(s.id) ?? 0) + 1);
  }
  const links: Array<{ breezeId: string; pcoId: string }> = [];
  const nearMisses: Array<{ breezeId: string; candidates: PcoSignup[] }> = [];
  for (const f of forms) {
    const c = exactOf.get(f.formId)!;
    if (c.length === 1 && claimedBy.get(c[0].id) === 1) {
      links.push({ breezeId: f.formId, pcoId: c[0].id });
      continue;
    }
    const near = signups.filter((s) => allowed(f, s) && (c.includes(s) || closeNames(f.name, s.name)));
    if (near.length) nearMisses.push({ breezeId: f.formId, candidates: near });
  }
  return { links, nearMisses };
}
