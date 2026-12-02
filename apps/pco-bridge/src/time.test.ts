import { strict as assert } from "node:assert";
import { test } from "node:test";
import { utcToLocal, localToUtc, todayLocal, addMonths } from "./time";

const NY = "America/New_York";

test("round-trips across DST", () => {
  for (const l of ["2026-11-01 01:30", "2026-03-08 03:30", "2026-07-04 19:00", "2026-12-06 09:30"])
    assert.equal(utcToLocal(localToUtc(l, NY).toISOString(), NY), l);
});

test("localToUtc in summer and winter", () => {
  assert.equal(localToUtc("2026-07-04 19:00", NY).toISOString(), "2026-07-04T23:00:00.000Z");
  assert.equal(localToUtc("2026-12-06 09:30", NY).toISOString(), "2026-12-06T14:30:00.000Z");
});

test("utcToLocal matches PCO's Sunday service", () => {
  assert.equal(utcToLocal("2026-12-06T14:30:00Z", NY), "2026-12-06 09:30");
});

test("todayLocal uses the church's date, not UTC's", () => {
  assert.equal(todayLocal(NY, new Date("2026-12-03T03:00:00Z")), "2026-12-02");
});

test("addMonths clamps to month end", () => {
  assert.equal(addMonths("2026-12-02", 12), "2027-12-02");
  assert.equal(addMonths("2027-01-31", 1), "2027-02-28");
});
