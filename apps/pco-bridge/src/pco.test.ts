import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { listInstances, listSignups, listPcoCalendars } from "./pco";
import type { FetchFn } from "./types";

const fx = (n: string) => readFileSync(join(__dirname, "..", "src", "fixtures", n), "utf8");
const cfg = { appId: "APPID", secret: "SECRET-VALUE" };
const NY = "America/New_York";
const noSleep = async () => {};

function serve(replies: Array<{ body: any; status?: number; headers?: Record<string, string> }>, seen: any[] = []): FetchFn {
  return (async (u: any, init: any) => {
    seen.push({ url: String(u), init });
    const r = replies.shift();
    if (!r) throw new Error("no more replies");
    return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers });
  }) as unknown as FetchFn;
}

test("listInstances parses the fixture with local times and event names", async () => {
  const page = JSON.parse(fx("pco-event-instances.json"));
  delete page.links.next;
  const seen: any[] = [];
  const out = await listInstances(cfg, "77", "2026-12-02", "2027-12-02", NY, { fetchFn: serve([{ body: page }], seen), sleep: noSleep });
  assert.equal(out.length, 5);
  assert.deepEqual(out[0], {
    id: "237090826", eventId: "17084689", calendarId: "77", name: "Sunday Service",
    startLocal: "2026-12-06 09:30", allDay: false, url: "https://calendar.planningcenteronline.com/events/17084689",
  });
  assert.match(seen[0].url, /where%5Bcalendar_ids%5D=77|where\[calendar_ids\]=77/);
  assert.match(seen[0].init.headers.Authorization, /^Basic /);
});

test("listInstances follows next links", async () => {
  const page = JSON.parse(fx("pco-event-instances.json"));
  const last = JSON.parse(fx("pco-event-instances.json"));
  delete last.links.next;
  last.data = last.data.map((d: any) => ({ ...d, id: d.id + "b" }));
  const out = await listInstances(cfg, "77", "2026-12-02", "2027-12-02", NY, { fetchFn: serve([{ body: page }, { body: last }]), sleep: noSleep });
  assert.equal(out.length, 10);
});

test("listInstances skips canceled instances", async () => {
  const page = JSON.parse(fx("pco-event-instances.json"));
  delete page.links.next;
  page.data[0].attributes.canceled = true;
  const out = await listInstances(cfg, "77", "2026-12-02", "2027-12-02", NY, { fetchFn: serve([{ body: page }]), sleep: noSleep });
  assert.equal(out.length, 4);
});

test("listInstances waits on 429", async () => {
  const page = JSON.parse(fx("pco-event-instances.json"));
  delete page.links.next;
  const waits: number[] = [];
  const seen: any[] = [];
  const out = await listInstances(cfg, "77", "2026-12-02", "2027-12-02", NY, {
    fetchFn: serve([{ body: "slow down", status: 429, headers: { "Retry-After": "2" } }, { body: page }], seen),
    sleep: async (ms: number) => { waits.push(ms); },
  });
  assert.equal(out.length, 5);
  assert.equal(seen.length, 2);
  assert.deepEqual(waits, [2000]);
});

test("listInstances gives up after 5 consecutive 429s", async () => {
  const r = Array.from({ length: 6 }, () => ({ body: "x", status: 429, headers: { "Retry-After": "0" } }));
  await assert.rejects(listInstances(cfg, "77", "2026-12-02", "2027-12-02", NY, { fetchFn: serve(r), sleep: noSleep }), /busy/);
});

test("a page without a data array throws", async () => {
  await assert.rejects(listInstances(cfg, "77", "2026-12-02", "2027-12-02", NY, { fetchFn: serve([{ body: { errors: [] } }]), sleep: noSleep }), /unexpected/);
});

test("errors never contain the secret", async () => {
  await assert.rejects(listSignups(cfg, { fetchFn: serve([{ body: "no", status: 401 }]), sleep: noSleep }), (e: any) => {
    assert.ok(!String(e).includes("SECRET-VALUE")); assert.match(String(e), /401/); return true;
  });
});

test("listSignups reads an empty list and asks for unarchived", async () => {
  const seen: any[] = [];
  const out = await listSignups(cfg, { fetchFn: serve([{ body: JSON.parse(fx("pco-signups.json")) }], seen), sleep: noSleep });
  assert.deepEqual(out, []);
  assert.match(seen[0].url, /filter=unarchived/);
});

test("listPcoCalendars maps id and name", async () => {
  const body = { data: [{ type: "Calendar", id: "5", attributes: { name: "Main" } }], links: {} };
  assert.deepEqual(await listPcoCalendars(cfg, { fetchFn: serve([{ body }]), sleep: noSleep }), [{ id: "5", name: "Main" }]);
});
