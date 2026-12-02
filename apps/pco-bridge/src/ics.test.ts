import { strict as assert } from "node:assert";
import { test } from "node:test";
import { buildIcs, eventUid, IcsItem } from "./ics";

const NY = "America/New_York";
const now = new Date("2026-12-02T12:00:00Z");
const item = (o: Partial<IcsItem>): IcsItem => ({
  instanceId: "1", name: "Men's Breakfast", startLocal: "2026-07-04 19:00", endLocal: "2026-07-04 20:30",
  allDay: false, location: "", ...o,
});
const unfold = (s: string) => s.replace(/\r\n /g, "");

test("timed event in UTC", () => {
  const s = buildIcs([item({})], NY, now);
  assert.match(s, /\r\nDTSTART:20260704T230000Z\r\n/);
  assert.match(s, /\r\nDTEND:20260705T003000Z\r\n/);
  assert.match(s, /\r\nDTSTAMP:20261202T120000Z\r\n/);
  assert.match(s, /^BEGIN:VCALENDAR\r\nVERSION:2\.0\r\nPRODID:-\/\/GRMC\/\/Breeze to PCO\/\/EN\r\n/);
  assert.match(s, /END:VCALENDAR\r\n$/);
});

test("all-day event as dates", () => {
  const s = buildIcs([item({ startLocal: "2026-12-25 00:00", endLocal: "2026-12-25 23:59", allDay: true })], NY, now);
  assert.match(s, /DTSTART;VALUE=DATE:20261225\r\n/);
  assert.match(s, /DTEND;VALUE=DATE:20261226\r\n/);
});

test("multi-day all-day event ends the day after its last day", () => {
  const s = buildIcs([item({ startLocal: "2026-12-24 00:00", endLocal: "2026-12-26 23:59", allDay: true })], NY, now);
  assert.match(s, /DTEND;VALUE=DATE:20261227\r\n/);
});

test("missing or backwards end becomes one hour", () => {
  assert.match(buildIcs([item({ endLocal: null })], NY, now), /DTEND:20260705T000000Z/);
  assert.match(buildIcs([item({ endLocal: "2026-07-04 18:00" })], NY, now), /DTEND:20260705T000000Z/);
});

test("escapes text", () => {
  const s = unfold(buildIcs([item({ name: "Soup, Salad; Bread\\Notes\nmore", location: "Hall, Room 2" })], NY, now));
  assert.ok(s.includes("SUMMARY:Soup\\, Salad\\; Bread\\\\Notes\\nmore\r\n"), s);
  assert.match(s, /LOCATION:Hall\\, Room 2\r\n/);
});

test("omits an empty location", () => {
  assert.ok(!buildIcs([item({ location: "" })], NY, now).includes("LOCATION"));
});

test("folds long UTF-8 lines at 75 octets", () => {
  const name = "Café ✝ ".repeat(30);
  const s = buildIcs([item({ name })], NY, now);
  for (const line of s.split("\r\n")) assert.ok(Buffer.byteLength(line) <= 75, line);
  assert.ok(unfold(s).includes("SUMMARY:" + name.replace(/,/g, "\\,")));
});

test("uses CRLF only", () => {
  const s = buildIcs([item({})], NY, now);
  assert.ok(!/[^\r]\n/.test(s));
});

test("UID is stable", () => {
  assert.equal(eventUid("123"), "breeze-123@pco-bridge.grmc.app");
  assert.match(buildIcs([item({ instanceId: "123" })], NY, now), /UID:breeze-123@pco-bridge\.grmc\.app/);
});
