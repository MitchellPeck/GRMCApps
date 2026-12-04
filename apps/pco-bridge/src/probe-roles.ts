// One-off probe: which household role changes does PCO accept? Asks for the PCO keys (hidden).
// Creates a few "ZZ Test Bridge" people and households, tries the changes on them, deletes them.
// Real households are only read, and only counted by role pattern — no names or ids are saved.
//   node dist/probe-roles.js
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function ask(label: string, key: string): Promise<string> {
  if (process.env[key]) return process.env[key]!.trim();
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  process.stdout.write(`${label} (paste it and press Enter; it stays hidden)\n`); // own line: readline clears its line
  (rl as any)._writeToOutput = () => {}; // nothing typed is shown
  const v = await new Promise<string>((r) => rl.question("", r));
  rl.close();
  process.stdout.write("\n");
  if (!v.trim()) throw new Error("nothing entered");
  return v.trim();
}

async function main() {
  const auth = "Basic " + Buffer.from(`${await ask("Planning Center application ID", "PCO_APP_ID")}:${await ask("Planning Center secret", "PCO_SECRET")}`).toString("base64");
  const pco = async (method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> => {
    for (let i = 0; i < 8; i++) {
      const r = await fetch(p.startsWith("http") ? p : `https://api.planningcenteronline.com/people/v2${p}`, {
        method, headers: { Authorization: auth, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      if (r.status === 429) { await sleep((parseInt(r.headers.get("Retry-After") || "20", 10) || 20) * 1000); continue; }
      const text = await r.text();
      let json: any = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      return { status: r.status, json };
    }
    throw new Error("Planning Center kept answering 429");
  };
  const why = (r: { json: any }) => (r.json?.errors ?? []).map((e: any) => [e.title, e.detail].filter(Boolean).join(": ")).join("; ");
  const out: { tests: string[]; patterns: Record<string, number> } = { tests: [], patterns: {} };
  const say = (line: string) => { out.tests.push(line); console.log(line); };

  // Check the keys before creating anything.
  const first = await pco("GET", "/households?per_page=1");
  if (first.status !== 200) throw new Error(`Planning Center answered ${first.status} — check the keys`);

  const people: string[] = [], households: string[] = [];
  const ref = (id: string) => ({ type: "Person", id });
  try {
    for (const n of ["A", "B", "C"]) {
      const r = await pco("POST", "/people", { data: { type: "Person", attributes: { first_name: `ZZ Test ${n}`, last_name: "Bridge" } } });
      if (!r.json?.data?.id) throw new Error(`couldn't create a test person (${r.status}) ${why(r)}`);
      people.push(r.json.data.id);
    }
    const [A, B, C] = people;
    const name = (id: string) => "ABC"[people.indexOf(id)] ?? "?";
    const members = async (h: string) => ((await pco("GET", `/households/${h}/household_memberships?per_page=100`)).json?.data ?? []) as any[];
    const pid = (m: any) => String(m.relationships?.person?.data?.id);
    const roles = async (h: string) => (await members(h)).map((m) => `${name(pid(m))}=${m.attributes?.household_role}`).sort().join(" ") || "(nobody)";
    const set = async (h: string, who: string, role: string) => {
      const m = (await members(h)).find((x) => pid(x) === who);
      if (!m) return say(`    ${name(who)} -> ${role}: not listed`);
      const r = await pco("PATCH", `/households/${h}/household_memberships/${m.id}`, { data: { type: "HouseholdMembership", id: m.id, attributes: { household_role: role } } });
      say(`    ${name(who)} -> ${role}: ${r.status} ${why(r)} [${await roles(h)}]`);
    };
    const drop = async (h: string, who: string) => {
      const m = (await members(h)).find((x) => pid(x) === who);
      const r = m ? await pco("DELETE", `/households/${h}/household_memberships/${m.id}`) : { status: 0, json: null };
      say(`    remove ${name(who)}: ${r.status} ${why(r)} [${await roles(h)}]`);
    };
    const join1 = async (h: string, who: string, role?: string) => {
      const r = await pco("POST", `/households/${h}/household_memberships`, { data: { type: "HouseholdMembership", attributes: role ? { household_role: role } : {}, relationships: { person: { data: ref(who) } } } });
      say(`    add ${name(who)} as ${role ?? "(no role)"}: ${r.status} ${why(r)} [${await roles(h)}]`);
    };
    const child = async (who: string, v?: boolean) => {
      if (v !== undefined) await pco("PATCH", `/people/${who}`, { data: { type: "Person", id: who, attributes: { child: v } } });
      else say(`    ${name(who)}'s profile says child=${(await pco("GET", `/people/${who}`)).json?.data?.attributes?.child}`);
    };
    const scenario = async (title: string, who: string[], steps: (h: string) => Promise<void>) => {
      const r = await pco("POST", "/households", { data: { type: "Household", attributes: { name: "ZZ Test Bridge Household" },
        relationships: { people: { data: who.map(ref) }, primary_contact: { data: ref(who[0]) } } } });
      const h = r.json?.data?.id;
      say(`${title}: created ${r.status} ${why(r)}${h ? ` [${await roles(h)}]` : ""}`);
      if (!h) return;
      households.push(h);
      await steps(h);
      const d = await pco("DELETE", `/households/${h}`);
      if (d.status < 300) households.splice(households.indexOf(h), 1);
    };
    await scenario("1 couple, through other_adult", [A, B], async (h) => { await set(h, A, "other_adult"); await set(h, B, "parent_guardian"); await set(h, A, "parent_guardian"); });
    await scenario("2 couple, straight to parent_guardian", [A, B], async (h) => { await set(h, A, "parent_guardian"); await set(h, B, "parent_guardian"); });
    await scenario("3 couple, through child", [A, B], async (h) => {
      await set(h, A, "child_or_dependent"); await child(A); await set(h, B, "parent_guardian"); await set(h, A, "parent_guardian"); await child(A); await child(A, false);
    });
    await scenario("4 couple, one taken out and put back", [A, B], async (h) => { await drop(h, B); await set(h, A, "parent_guardian"); await join1(h, B, "parent_guardian"); });
    await scenario("5 one parent, then others join", [A], async (h) => { await set(h, A, "parent_guardian"); await join1(h, B); await drop(h, B); await join1(h, B, "adult"); await drop(h, B); await join1(h, B, "other_adult"); await set(h, B, "parent_guardian"); });
    await child(C, true);
    await scenario("6 couple with a child, through other_adult", [A, B, C], async (h) => { await set(h, A, "other_adult"); await set(h, B, "parent_guardian"); await set(h, A, "parent_guardian"); });
    await scenario("7 couple with a child, straight", [A, B, C], async (h) => { await set(h, A, "parent_guardian"); await set(h, B, "parent_guardian"); });
    await pco("PATCH", `/people/${B}`, { data: { type: "Person", id: B, attributes: { status: "inactive" } } });
    await scenario("8 one of the couple is inactive", [A, B], async (h) => { await set(h, A, "parent_guardian"); await set(h, A, "other_adult"); });

    console.log("Counting role patterns in your households (a few minutes, read only)…");
    const status = new Map<string, string>();
    for (let url: string | null = "/people?per_page=100"; url; ) {
      const r = await pco("GET", url);
      if (r.status !== 200) throw new Error(`reading people answered ${r.status}`);
      for (const p of r.json.data) status.set(String(p.id), String(p.attributes?.status));
      url = r.json.links?.next ?? null;
    }
    for (let url: string | null = "/households?per_page=100"; url; ) {
      const r = await pco("GET", url);
      if (r.status !== 200) throw new Error(`reading households answered ${r.status}`);
      for (const h of r.json.data) {
        if (households.includes(h.id)) continue;
        const ms = await members(h.id);
        const key = ms.map((m) => `${m.attributes?.household_role}${status.get(pid(m)) === "active" ? "" : `(${status.get(pid(m)) ?? "not listed"})`}${m.attributes?.pending ? "(pending)" : ""}`).sort().join(" + ") +
          (h.attributes?.member_count === ms.length ? "" : ` | says ${h.attributes?.member_count} members`);
        out.patterns[key] = (out.patterns[key] ?? 0) + 1;
      }
      url = r.json.links?.next ?? null;
    }
  } finally {
    for (const h of households) await pco("DELETE", `/households/${h}`).catch(() => {});
    for (const p of people) {
      const r = await pco("DELETE", `/people/${p}`).catch(() => ({ status: 0 }));
      if (r.status >= 300 || !r.status) say(`Couldn't delete a test person (${r.status}) — delete "ZZ Test … Bridge" in Planning Center`);
    }
    writeFileSync(join(__dirname, "..", "src", "fixtures", "people-pco-roles.json"), JSON.stringify(out, null, 2) + "\n");
    console.log("Done. Results saved for Claude.");
  }
}

main().catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });
