// The "Adults and children" rules on the page.
import { Pool } from "pg";
import { setSetting } from "../settings";
import { listProfileFields } from "./breeze-people";
import { GroupRules, groupOf } from "./mapping";
import { groupRules, RunDeps } from "./run-people";
import { configured } from "./membership";
import type { BreezePerson } from "./types";

const ROLE = "family_role";

export async function groupsView(db: Pool, deps: RunDeps = {}) {
  const cfg = await configured(db);
  const people: BreezePerson[] = (await db.query("SELECT data FROM people_snapshot")).rows.map((r: any) => r.data);
  const roles = [...new Set(people.map((p) => p.fields[ROLE]).filter(Boolean))].sort();
  const profile = (await listProfileFields(cfg.breeze, deps)).filter((f) => !["name", "family", "email", "phone", "address"].includes(f.type));
  const fields = [{ id: ROLE, name: "Family role", values: roles }, ...profile.map((f) => ({ id: f.valueKey, name: f.type === "birthdate" ? "Birthday" : f.name, values: f.options }))];
  const saved = await groupRules(db);
  // A starting point until rules are saved; nothing uses it before then.
  const g: GroupRules = saved ?? {
    rules: fields.flatMap((f) => f.values.filter((v) => /^child$/i.test(v)).map((value) => ({ field: f.id, value, group: "child" as const }))),
    otherwise: "adult",
  };
  const counts = { child: 0, adult: 0, leave: 0 };
  for (const p of people) counts[groupOf(p, g)]++;
  return { fields, ...g, saved: !!saved, counts };
}

export function validGroups(b: any): b is GroupRules {
  const s = (v: unknown) => typeof v === "string" && v.length <= 200;
  return !!b && ["child", "adult", "leave"].includes(b.otherwise) && Array.isArray(b.rules) && b.rules.length <= 50 &&
    b.rules.every((r: any) => r && s(r.field) && r.field && s(r.value) && ["child", "adult"].includes(r.group));
}

export async function saveGroups(db: Pool, g: GroupRules): Promise<void> {
  await setSetting(db, "people_groups", JSON.stringify({ rules: g.rules.map(({ field, value, group }) => ({ field, value, group })), otherwise: g.otherwise }));
}
