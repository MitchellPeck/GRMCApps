import { strict as assert } from "node:assert";
import { test } from "node:test";
import { normName, closeNames, matchEvents, matchForms, MatchBreeze } from "./match";
import type { PcoInstance, BreezeForm, PcoSignup } from "./types";

const b = (id: string, name: string, start: string, o: Partial<MatchBreeze> = {}): MatchBreeze => ({
  breezeId: id, name, startLocal: start, allDay: false, pcoCalendarId: "C1", sent: null, ...o,
});
const p = (id: string, name: string, start: string, o: Partial<PcoInstance> = {}): PcoInstance => ({
  id, eventId: "e" + id, calendarId: "C1", name, startLocal: start, allDay: false, url: "u" + id, ...o,
});

test("normName ignores case, punctuation and spacing", () => {
  assert.equal(normName("  Men's   Breakfast! "), "mens breakfast");
});

test("closeNames", () => {
  assert.equal(closeNames("Christmas Eve Service", "Christmas Eve Candlelight"), true);
  assert.equal(closeNames("Youth Night", "Men's Breakfast"), false);
  assert.equal(closeNames("Men's Breakfast Club - J. Christopher's", "Men's Breakfast Club"), true);
});

test("links exact name and time ignoring case and punctuation", () => {
  const r = matchEvents({ breeze: [b("1", "Men's Breakfast", "2026-12-10 08:00")], pco: [p("9", "mens breakfast", "2026-12-10 08:00")], notSame: new Set() });
  assert.deepEqual(r.links, [{ breezeId: "1", pcoId: "9" }]);
  assert.deepEqual(r.nearMisses, []);
});

test("does not link when names match but times differ on the same day", () => {
  const r = matchEvents({ breeze: [b("1", "Men's Breakfast", "2026-12-10 08:00")], pco: [p("9", "Men's Breakfast", "2026-12-10 08:30")], notSame: new Set() });
  assert.deepEqual(r.links, []);
  assert.equal(r.nearMisses[0].candidates[0].id, "9");
});

test("same name on a different day is neither a link nor a near miss", () => {
  const r = matchEvents({ breeze: [b("1", "Sunday School", "2026-12-13 09:30")], pco: [p("9", "Sunday School", "2026-12-06 09:30")], notSame: new Set() });
  assert.deepEqual(r, { links: [], nearMisses: [] });
});

test("two same-name same-time Breeze events both go to near misses", () => {
  const r = matchEvents({
    breeze: [b("1", "Choir", "2026-12-10 19:00"), b("2", "Choir", "2026-12-10 19:00")],
    pco: [p("9", "Choir", "2026-12-10 19:00")], notSame: new Set(),
  });
  assert.deepEqual(r.links, []);
  assert.deepEqual(r.nearMisses.map((n) => n.breezeId).sort(), ["1", "2"]);
});

test("links a sent event by its sent snapshot after a Breeze rename", () => {
  const r = matchEvents({
    breeze: [b("1", "Advent Concert (moved)", "2026-12-20 18:00", { sent: { name: "Advent Concert", startLocal: "2026-12-20 16:00", allDay: false } })],
    pco: [p("9", "Advent Concert", "2026-12-20 16:00")], notSame: new Set(),
  });
  assert.deepEqual(r.links, [{ breezeId: "1", pcoId: "9" }]);
});

test("only looks at the mapped PCO calendar", () => {
  const r = matchEvents({ breeze: [b("1", "Choir", "2026-12-10 19:00")], pco: [p("9", "Choir", "2026-12-10 19:00", { calendarId: "C2" })], notSame: new Set() });
  assert.deepEqual(r, { links: [], nearMisses: [] });
});

test("notSame pair is never offered", () => {
  const r = matchEvents({ breeze: [b("1", "Christmas Eve Service", "2026-12-24 19:00")], pco: [p("9", "Christmas Eve Candlelight", "2026-12-24 19:00")], notSame: new Set(["1|9"]) });
  assert.deepEqual(r, { links: [], nearMisses: [] });
});

test("close name same time is a near miss", () => {
  const r = matchEvents({ breeze: [b("1", "Christmas Eve Service", "2026-12-24 19:00")], pco: [p("9", "Christmas Eve Candlelight", "2026-12-24 19:00")], notSame: new Set() });
  assert.equal(r.nearMisses.length, 1);
});

test("all-day matches by date only", () => {
  const r = matchEvents({
    breeze: [b("1", "Office Closed", "2026-12-25 00:00", { allDay: true })],
    pco: [p("9", "Office closed", "2026-12-25 00:00", { allDay: true })], notSame: new Set(),
  });
  assert.deepEqual(r.links, [{ breezeId: "1", pcoId: "9" }]);
});

test("matchForms exact and near", () => {
  const f = (id: string, name: string): BreezeForm => ({ formId: id, name, slug: "s", createdOn: "2026-01-01" });
  const s = (id: string, name: string): PcoSignup => ({ id, name, url: "u" });
  const r = matchForms([f("1", "Homecoming BBQ 2026"), f("2", "Women of Grace Dinner and Speaker"), f("3", "Easter Lilies 2026")],
    [s("a", "homecoming bbq 2026"), s("b", "Women of Grace Dinner")], new Set());
  assert.deepEqual(r.links, [{ breezeId: "1", pcoId: "a" }]);
  assert.deepEqual(r.nearMisses.map((n: any) => [n.breezeId, n.candidates.map((c: any) => c.id)]), [["2", ["b"]]]);
});

test("all-day near miss one day apart (PCO may store all-day dates in UTC)", () => {
  const r = matchEvents({
    breeze: [b("1", "Office Closed", "2026-12-25 00:00", { allDay: true })],
    pco: [p("9", "Office Closed", "2026-12-24 00:00", { allDay: true })], notSame: new Set(),
  });
  assert.deepEqual(r.links, []);
  assert.equal(r.nearMisses[0].candidates[0].id, "9");
});

test("timed events one day apart are not near misses", () => {
  const r = matchEvents({ breeze: [b("1", "Choir", "2026-12-10 19:00")], pco: [p("9", "Choir", "2026-12-09 19:00")], notSame: new Set() });
  assert.deepEqual(r.nearMisses, []);
});

test("a sent event's near miss also uses the sent name and day", () => {
  const r = matchEvents({
    breeze: [b("1", "Totally Renamed", "2026-12-21 18:00", { sent: { name: "Advent Concert", startLocal: "2026-12-20 16:00", allDay: false } })],
    pco: [p("9", "Advent Concert Choir", "2026-12-20 16:00")], notSame: new Set(),
  });
  assert.equal(r.nearMisses[0].candidates[0].id, "9");
});
