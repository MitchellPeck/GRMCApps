// Links Breeze people to PCO people (pure). Never guesses: only the stored Breeze id, or a
// one-to-one name + contact match, links automatically; anything else goes to a person.
import type { BreezePerson } from "./types";
import type { PcoPerson } from "./pco-people";
import { emailKey, phoneKey } from "./diff";
import { normName } from "../match";

export interface PeopleMatch {
  links: Array<{ breezeId: string; pcoId: string; how: "breeze-id" | "name+contact" }>;
  candidates: Array<{ breezeId: string; pcoIds: string[] }>;
  breezeOnly: string[];
  pcoOnlyCount: number;
}

const contacts = (p: { emails: Array<{ address: string }>; phones: Array<{ number: string }> }) => [
  ...p.emails.map((e) => "e:" + emailKey(e.address)),
  ...p.phones.map((x) => "p:" + phoneKey(x.number)).filter((k) => k.length > 6),
];

export interface MatchOpts { currentBreezeIds?: Set<string>; reofferPco?: Set<string> }
export function matchPeople(breeze: BreezePerson[], pco: PcoPerson[], linkedBreeze: Set<string>, linkedPco: Set<string>, opts: MatchOpts = {}): PeopleMatch {
  const out: PeopleMatch = { links: [], candidates: [], breezeOnly: [], pcoOnlyCount: 0 };
  // "Stale" PCO records: linked to someone now missing from Breeze, or carrying a Breeze id
  // that no longer exists. A re-entered person may be one of them — offer, never auto-link.
  const stale = (p: PcoPerson) => !!opts.reofferPco?.has(p.id) ||
    (!!p.remoteId && !!opts.currentBreezeIds && !opts.currentBreezeIds.has(p.remoteId));
  const freePco = pco.filter((p) => !linkedPco.has(p.id) || !!opts.reofferPco?.has(p.id));
  const todo = breeze.filter((b) => !linkedBreeze.has(b.breezeId));
  const usedPco = new Set<string>();
  const offered = new Set<string>();

  // 1. The Breeze id the earlier import stored in remote_id.
  const byRemote = new Map<string, PcoPerson[]>();
  for (const p of freePco) if (p.remoteId && !stale(p)) byRemote.set(p.remoteId, [...(byRemote.get(p.remoteId) ?? []), p]);
  const rest: BreezePerson[] = [];
  for (const b of todo) {
    const hits = byRemote.get(b.breezeId) ?? [];
    if (hits.length === 1) { out.links.push({ breezeId: b.breezeId, pcoId: hits[0].id, how: "breeze-id" }); usedPco.add(hits[0].id); }
    else if (hits.length > 1) { out.candidates.push({ breezeId: b.breezeId, pcoIds: hits.map((h) => h.id) }); hits.forEach((h) => offered.add(h.id)); }
    else rest.push(b);
  }

  // A PCO person carrying someone's Breeze id is that someone's record, never offered by name.
  const pool = freePco.filter((p) => !p.remoteId && !stale(p) && !usedPco.has(p.id));
  const offerable = freePco.filter((p) => (!p.remoteId || stale(p)) && !usedPco.has(p.id));
  // Contact values shared by several Breeze people (a family email) aren't evidence of identity.
  const owners = new Map<string, number>();
  for (const b of breeze) for (const k of new Set(contacts(b))) owners.set(k, (owners.get(k) ?? 0) + 1);
  const own = (b: BreezePerson) => new Set(contacts(b).filter((k) => owners.get(k) === 1));
  const fullName = (first: string, last: string) => `${normName(first)} ${normName(last)}`;

  // 2. Same full name and a contact value only this Breeze person has, one-to-one.
  const exact = new Map<string, PcoPerson[]>();
  const claims = new Map<string, number>();
  for (const b of rest) {
    const mine = own(b);
    const c = pool.filter((p) => fullName(p.firstName, p.lastName) === fullName(b.firstName, b.lastName) && contacts(p).some((k) => mine.has(k)));
    exact.set(b.breezeId, c);
    for (const p of c) claims.set(p.id, (claims.get(p.id) ?? 0) + 1);
  }
  for (const b of rest) {
    const c = exact.get(b.breezeId)!;
    if (c.length === 1 && claims.get(c[0].id) === 1) {
      out.links.push({ breezeId: b.breezeId, pcoId: c[0].id, how: "name+contact" });
      usedPco.add(c[0].id);
      continue;
    }
    // 3. Same last name and (same first name, or a contact value only this person has).
    const mine = own(b);
    const near = offerable.filter((p) => !usedPco.has(p.id) && normName(p.lastName) === normName(b.lastName) &&
      (normName(p.firstName) === normName(b.firstName) || contacts(p).some((k) => mine.has(k))));
    if (near.length) { out.candidates.push({ breezeId: b.breezeId, pcoIds: near.map((p) => p.id) }); near.forEach((p) => offered.add(p.id)); }
    else out.breezeOnly.push(b.breezeId);
  }
  out.pcoOnlyCount = freePco.filter((p) => !usedPco.has(p.id) && !offered.has(p.id)).length;
  return out;
}
