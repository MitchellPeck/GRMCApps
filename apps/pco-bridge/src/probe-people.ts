// One-off probe for the people sync (Part 2). Saves only *shapes* of people records
// (see shape.ts) plus org configuration (field lists), and prints counts — never names
// or contact details.
//   BREEZE_SUBDOMAIN=… BREEZE_API_KEY=… PCO_APP_ID=… PCO_SECRET=… node dist/probe-people.js
//   … node dist/probe-people.js --write-check     (also creates, edits and deletes ONE
//                                                   PCO person named "ZZ Test Bridge")
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { shapeOf } from "./shape";

const OUT = join(__dirname, "..", "src", "fixtures");
const env = (k: string) => {
  const v = (process.env[k] || "").trim();
  if (!v) throw new Error(`set ${k}`);
  return v;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const save = (name: string, data: unknown) => {
  writeFileSync(join(OUT, name), JSON.stringify(data, null, 2) + "\n");
  console.log(`wrote fixtures/${name}`);
};

async function main() {
  mkdirSync(OUT, { recursive: true });
  const sub = env("BREEZE_SUBDOMAIN").toLowerCase();
  if (!/^[a-z0-9-]+$/.test(sub)) throw new Error("bad subdomain");
  const bzKey = env("BREEZE_API_KEY");
  const pcoAuth = "Basic " + Buffer.from(`${env("PCO_APP_ID")}:${env("PCO_SECRET")}`).toString("base64");

  const bz = async (p: string) => {
    await sleep(3500); // Breeze allows ~20 requests a minute
    const r = await fetch(`https://${sub}.breezechms.com${p}`, { headers: { "Api-Key": bzKey } });
    if (r.status !== 200) throw new Error(`Breeze ${p.split("?")[0]} → ${r.status}`);
    return r.json();
  };
  const pco = async (method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> => {
    for (let i = 0; i < 6; i++) {
      const r = await fetch(p.startsWith("http") ? p : `https://api.planningcenteronline.com${p}`, {
        method, headers: { Authorization: pcoAuth, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (r.status === 429) { await sleep((parseInt(r.headers.get("Retry-After") || "20", 10) || 20) * 1000); continue; }
      const text = await r.text();
      let json: any = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      return { status: r.status, json };
    }
    throw new Error("PCO kept answering 429");
  };
  const pcoAll = async (p: string) => {
    const data: any[] = [];
    let url: string | null = p;
    while (url) {
      const r = await pco("GET", url);
      if (r.status !== 200) throw new Error(`PCO ${p.split("?")[0]} → ${r.status}`);
      data.push(...r.json.data);
      url = r.json.links?.next ?? null;
    }
    return data;
  };

  // ── Breeze ────────────────────────────────────────────────────────────────
  save("people-breeze-profile.json", await bz("/api/profile")); // org field configuration, not personal
  const sample = await bz("/api/people?details=1&limit=3");
  save("people-breeze-list.json", shapeOf(sample));
  const breezeIds = new Set<string>();
  for (let offset = 0; ; offset += 500) {
    const page = await bz(`/api/people?limit=500&offset=${offset}`);
    if (!Array.isArray(page)) throw new Error("Breeze people page was not a list");
    for (const p of page) breezeIds.add(String(p.id));
    if (page.length < 500) break;
  }
  // One person who belongs to a family, for the family shape.
  let famShape: unknown = null;
  for (const p of Array.isArray(sample) ? sample : []) {
    const one = await bz(`/api/people/${encodeURIComponent(p.id)}?details=1`);
    if (Array.isArray(one?.family) && one.family.length) { famShape = shapeOf(one); break; }
  }
  save("people-breeze-family.json", famShape ?? { note: "none of the first 3 people had a family" });

  // ── PCO ───────────────────────────────────────────────────────────────────
  const fieldDefs = await pcoAll("/people/v2/field_definitions?per_page=100");
  save("people-pco-field-definitions.json",
    fieldDefs.map((f: any) => ({ id: f.id, name: f.attributes?.name, data_type: f.attributes?.data_type, deleted_at: f.attributes?.deleted_at ?? null })));
  const first = await pco("GET", "/people/v2/people?include=emails,phone_numbers,addresses,field_data,households&per_page=3");
  save("people-pco-person.json", shapeOf(first.json));

  const people = await pcoAll("/people/v2/people?include=field_data&per_page=100");
  const memberships = new Map<string, number>();
  let remoteSet = 0, remoteMatchesBreeze = 0;
  for (const p of people) {
    const m = p.attributes?.membership ?? "(none)";
    memberships.set(m, (memberships.get(m) ?? 0) + 1);
    const rid = p.attributes?.remote_id;
    if (rid !== null && rid !== undefined && rid !== "") { remoteSet++; if (breezeIds.has(String(rid))) remoteMatchesBreeze++; }
  }
  // Custom fields whose values are Breeze ids (the CSV import may have put them there).
  const fd = await pcoAll("/people/v2/field_data?per_page=100");
  const byDef = new Map<string, { digits: number; matches: number }>();
  for (const d of fd) {
    const def = String(d.relationships?.field_definition?.data?.id ?? "");
    const v = String(d.attributes?.value ?? "");
    const c = byDef.get(def) ?? { digits: 0, matches: 0 };
    if (/^\d+$/.test(v)) { c.digits++; if (breezeIds.has(v)) c.matches++; }
    byDef.set(def, c);
  }
  const summary = {
    breezePeople: breezeIds.size,
    pcoPeople: people.length,
    pcoRemoteIdSet: remoteSet,
    pcoRemoteIdMatchingABreezeId: remoteMatchesBreeze,
    customFieldsHoldingBreezeIds: [...byDef.entries()].filter(([, c]) => c.matches > 0)
      .map(([id, c]) => ({ fieldDefinitionId: id, name: fieldDefs.find((f: any) => f.id === id)?.attributes?.name, matches: c.matches })),
    membershipValues: Object.fromEntries(memberships), // org's membership types with counts
  };
  save("people-summary.json", summary);
  console.log(JSON.stringify(summary, null, 2));

  if (!process.argv.includes("--write-check")) return;

  // ── Write check on ONE throwaway person ──────────────────────────────────
  const results: Array<{ step: string; status: number; note?: string }> = [];
  const note = (r: { status: number; json: any }) => (r.json?.errors ?? []).map((e: any) => [e.title, e.detail].filter(Boolean).join(": ")).join("; ") || undefined;
  const record = (step: string, r: { status: number; json: any }) => { results.push({ step, status: r.status, note: note(r) }); return r; };
  const created = record("create person", await pco("POST", "/people/v2/people",
    { data: { type: "Person", attributes: { first_name: "ZZ Test", last_name: "Bridge" } } }));
  const id = created.json?.data?.id;
  if (!id) { save("people-pco-writecheck.json", results); throw new Error("could not create the test person"); }
  try {
    const someMembership = [...memberships.keys()].find((m) => m !== "(none)") ?? "Member";
    const textDef = fieldDefs.find((f: any) => ["string", "text"].includes(f.attributes?.data_type) && !f.attributes?.deleted_at);
    const attrs: Array<[string, unknown]> = [
      ["remote_id", 999999999], ["membership", someMembership], ["status", "inactive"], ["status", "active"],
      ["birthdate", "1990-01-01"], ["anniversary", "2015-06-01"], ["gender", "Male"], ["nickname", "ZZ"],
      ["grade", 5], ["marital_status", "Single"],
    ];
    for (const [k, v] of attrs)
      record(`patch ${k}=${JSON.stringify(v)}`, await pco("PATCH", `/people/v2/people/${id}`, { data: { type: "Person", id, attributes: { [k]: v } } }));
    const subs: Array<[string, string, Record<string, unknown>, Record<string, unknown>]> = [
      ["emails", "Email", { address: "zz-test-bridge@example.com", location: "Home", primary: true }, { location: "Work" }],
      ["phone_numbers", "PhoneNumber", { number: "555-555-0100", location: "Mobile", primary: true }, { location: "Home" }],
      ["addresses", "Address", { street_line_1: "1 Test St", city: "Marietta", state: "GA", zip: "30062", location: "Home", primary: true }, { location: "Work" }],
    ];
    for (const [path, type, add, patch] of subs) {
      const r = record(`add ${path}`, await pco("POST", `/people/v2/people/${id}/${path}`, { data: { type, attributes: add } }));
      const sid = r.json?.data?.id;
      if (sid) {
        record(`patch ${path}`, await pco("PATCH", `/people/v2/people/${id}/${path}/${sid}`, { data: { type, id: sid, attributes: patch } }));
        record(`delete ${path}`, await pco("DELETE", `/people/v2/people/${id}/${path}/${sid}`));
      }
    }
    if (textDef) {
      const r = record(`add field_datum (${textDef.attributes?.name})`, await pco("POST", `/people/v2/people/${id}/field_data`,
        { data: { type: "FieldDatum", attributes: { field_definition_id: Number(textDef.id), value: "zz" } } }));
      const did = r.json?.data?.id;
      if (did) record("delete field_datum", await pco("DELETE", `/people/v2/field_data/${did}`));
    }
    const hh = record("create household", await pco("POST", "/people/v2/households", { data: { type: "Household",
      attributes: { name: "ZZ Test Bridge Household" },
      relationships: { people: { data: [{ type: "Person", id }] }, primary_contact: { data: { type: "Person", id } } } } }));
    const hid = hh.json?.data?.id;
    if (hid) record("delete household", await pco("DELETE", `/people/v2/households/${hid}`));
  } finally {
    record("delete person", await pco("DELETE", `/people/v2/people/${id}`));
    save("people-pco-writecheck.json", results);
    console.log(results.map((r) => `${r.status}  ${r.step}${r.note ? "  — " + r.note : ""}`).join("\n"));
  }
}

main().catch((e) => { console.error(String(e)); process.exit(1); });
