// One-off: records what Breeze and PCO actually send, as redacted fixtures for tests.
// Read-only (GET only). Never fetches registration *entries* (who registered).
//   BREEZE_SUBDOMAIN=… BREEZE_API_KEY=… PCO_APP_ID=… PCO_SECRET=… node dist/probe.js
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { redact } from "./redact";

const OUT = join(__dirname, "..", "src", "fixtures");
const env = (k: string) => {
  const v = (process.env[k] || "").trim();
  if (!v) throw new Error(`set ${k}`);
  return v;
};

async function getJson(url: string, headers: Record<string, string>): Promise<any> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  if (res.status !== 200) return { probe_error: `HTTP ${res.status}`, url_path: new URL(url).pathname };
  try { return JSON.parse(text); } catch { return { probe_error: "not JSON", sample: text.slice(0, 200) }; }
}

function save(name: string, data: any) {
  writeFileSync(join(OUT, name), JSON.stringify(redact(data), null, 2) + "\n");
  console.log(`wrote fixtures/${name}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ymd = (d: Date) => d.toISOString().slice(0, 10);

async function main() {
  mkdirSync(OUT, { recursive: true });
  const sub = env("BREEZE_SUBDOMAIN").toLowerCase();
  if (!/^[a-z0-9-]+$/.test(sub)) throw new Error("bad subdomain");
  const bz = (p: string) => getJson(`https://${sub}.breezechms.com${p}`, { "Api-Key": env("BREEZE_API_KEY") });
  const pcoAuth = "Basic " + Buffer.from(`${env("PCO_APP_ID")}:${env("PCO_SECRET")}`).toString("base64");
  const pco = (p: string) => getJson(`https://api.planningcenteronline.com${p}`, { Authorization: pcoAuth });

  const today = new Date();
  const later = new Date(today.getTime() + 60 * 864e5);

  // Breeze allows ~20 requests a minute: space calls out.
  const cals = await bz("/api/events/calendars/list");
  save("breeze-calendars.json", cals);
  await sleep(3500);

  const all = await bz(`/api/events?start=${ymd(today)}&end=${ymd(later)}&details=1&limit=500`);
  save("breeze-events.json", Array.isArray(all) ? all.slice(0, 25) : all);
  await sleep(3500);

  if (Array.isArray(all) && all.length) {
    // A few single-event details, preferring ones whose list row mentions registration/forms.
    const hint = (e: any) => /regist|form|sign/i.test(JSON.stringify(e));
    const picks = [...all.filter(hint).slice(0, 3), ...all.filter((e) => !hint(e)).slice(0, 2)];
    const details = [];
    for (const e of picks) {
      details.push(await bz(`/api/events/list_event?instance_id=${encodeURIComponent(e.id)}&details=1&schedule=1&eligible=1`));
      await sleep(3500);
    }
    save("breeze-event-detail.json", details);
  }

  const forms = await bz("/api/forms/list_forms?is_archived=0");
  save("breeze-forms.json", forms);
  await sleep(3500);
  if (Array.isArray(forms) && forms.length) {
    save("breeze-form-fields.json", await bz(`/api/forms/list_form_fields?form_id=${encodeURIComponent(forms[0].id)}`));
  }

  save("pco-event-instances.json",
    await pco(`/calendar/v2/event_instances?include=event&per_page=5&where[starts_at][gte]=${today.toISOString()}&order=starts_at`));
  save("pco-events.json", await pco(`/calendar/v2/events?per_page=5&filter=future`));
  save("pco-signups.json", await pco(`/registrations/v2/signups?per_page=5`));
  console.log("done — check fixtures/ for probe_error entries");
}

main().catch((e) => { console.error(String(e)); process.exit(1); });
