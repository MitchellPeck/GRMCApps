// What to write to PCO for one person: the desired state compared with what the helper
// last sent (pure). Multi-values are only ever removed if they are in `sent`, and an
// entry only gets into `sent` by being written by the helper or matching Breeze at link
// time — so PCO-only emails, phones and addresses are never touched.
import type { Address, Email, Phone } from "./types";
import type { AttrValue, Desired } from "./mapping";
import type { PcoPerson, SubKind } from "./pco-people";

type Entry = Email | Phone | Address;
export interface SentState {
  attrs: Record<string, AttrValue>;
  custom: Record<string, string>;
  emails: Array<Email & { id: string }>;
  phones: Array<Phone & { id: string }>;
  addresses: Array<Address & { id: string }>;
}
export type Op =
  | { kind: "patch"; attrs: Record<string, AttrValue> }
  | { kind: "custom"; fieldId: string; value: string }
  | { kind: "add"; sub: SubKind; value: Entry }
  | { kind: "update"; sub: SubKind; id: string; value: Entry }
  | { kind: "remove"; sub: SubKind; id: string };

export const emailKey = (a: string) => a.trim().toLowerCase();
export const phoneKey = (n: string) => n.replace(/\D/g, "").slice(-10);
export const addressKey = (a: Address) => `${a.street.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}|${a.zip.slice(0, 5)}`;

const KINDS: Array<{ sub: SubKind; field: "emails" | "phones" | "addresses"; key: (e: any) => string; same: (a: any, b: any) => boolean }> = [
  { sub: "emails", field: "emails", key: (e: Email) => emailKey(e.address), same: (a: Email, b: Email) => a.primary === b.primary },
  { sub: "phone_numbers", field: "phones", key: (e: Phone) => phoneKey(e.number), same: (a: Phone, b: Phone) => a.primary === b.primary && a.kind === b.kind },
  { sub: "addresses", field: "addresses", key: addressKey,
    same: (a: Address, b: Address) => a.primary === b.primary && a.kind === b.kind && a.city === b.city && a.state === b.state && a.street === b.street && a.zip === b.zip },
];

export const norm = (v: AttrValue | undefined) => (v === null || v === undefined || v === "" ? null : String(v));

export function sentAtLink(pco: PcoPerson, want: Desired): SentState {
  const attrs: Record<string, AttrValue> = {};
  // Only attributes PCO actually reported count as "already there"; the rest get written once.
  for (const k of Object.keys(want.attrs)) if (k in pco.attrs) attrs[k] = pco.attrs[k];
  const owned = <T>(field: "emails" | "phones" | "addresses", key: (e: any) => string) => {
    const wanted = want[field];
    if (!wanted) return [] as T[];
    const keys = new Set(wanted.map(key).filter(Boolean));
    return (pco[field] as any[]).filter((e) => keys.has(key(e))) as T[];
  };
  return {
    attrs, custom: {},
    emails: owned("emails", KINDS[0].key),
    phones: owned("phones", KINDS[1].key),
    addresses: owned("addresses", KINDS[2].key),
  };
}

export function diff(sent: SentState, want: Desired): Op[] {
  const ops: Op[] = [];
  const changed: Record<string, AttrValue> = {};
  for (const [k, v] of Object.entries(want.attrs)) if (norm(v) !== norm(sent.attrs[k])) changed[k] = v;
  if (Object.keys(changed).length) ops.push({ kind: "patch", attrs: changed });
  for (const [fieldId, v] of Object.entries(want.custom)) if (v !== (sent.custom[fieldId] ?? "")) ops.push({ kind: "custom", fieldId, value: v });
  for (const k of KINDS) {
    const wanted = want[k.field] as Entry[] | null;
    if (!wanted) continue;
    const sentList = sent[k.field] as Array<Entry & { id: string }>;
    const used = new Set<string>();
    for (const w of wanted) {
      const s = sentList.find((x) => !used.has(x.id) && k.key(x) === k.key(w));
      if (s) { used.add(s.id); if (!k.same(s, w)) ops.push({ kind: "update", sub: k.sub, id: s.id, value: w }); }
      else ops.push({ kind: "add", sub: k.sub, value: w });
    }
    for (const s of sentList) if (!used.has(s.id)) ops.push({ kind: "remove", sub: k.sub, id: s.id });
  }
  return ops;
}

const FIELD_OF: Record<SubKind, "emails" | "phones" | "addresses"> = { emails: "emails", phone_numbers: "phones", addresses: "addresses" };

export function applyOk(sent: SentState, op: Op, newId?: string): SentState {
  const next: SentState = { attrs: { ...sent.attrs }, custom: { ...sent.custom }, emails: [...sent.emails], phones: [...sent.phones], addresses: [...sent.addresses] };
  if (op.kind === "patch") Object.assign(next.attrs, op.attrs);
  else if (op.kind === "custom") next.custom[op.fieldId] = op.value;
  else {
    const f = FIELD_OF[op.sub];
    const list = next[f] as any[];
    if (op.kind === "add") list.push({ ...op.value, id: newId ?? "" });
    else if (op.kind === "update") (next as any)[f] = list.map((x) => (x.id === op.id ? { ...op.value, id: op.id } : x));
    else (next as any)[f] = list.filter((x) => x.id !== op.id);
  }
  return next;
}
