import { strict as assert } from "node:assert";
import { test } from "node:test";
import { redact } from "./redact";

test("redact hides emails, phones and contact keys at any depth", () => {
  const out = redact({
    name: "Advent Concert",
    description: "Questions? write jo@example.org or call (616) 555-1234.",
    contact: { email: "x@y.z", home_phone: "555-9876", street_address: "1 Main St" },
    list: [{ note: "616.555.0000" }],
    count: 3,
  });
  assert.equal(out.name, "Advent Concert");
  assert.equal(out.count, 3);
  assert.ok(!JSON.stringify(out).includes("jo@example.org"));
  assert.ok(!JSON.stringify(out).includes("555-1234"));
  assert.equal(out.contact.email, "redacted");
  assert.equal(out.contact.home_phone, "redacted");
  assert.equal(out.contact.street_address, "redacted");
  assert.ok(!JSON.stringify(out).includes("616.555.0000"));
});

test("redact leaves dates and ids alone", () => {
  const out = redact({ id: "12345678", start_datetime: "2026-12-13 08:00:00", starts_at: "2026-12-13T13:00:00Z" });
  assert.deepEqual(out, { id: "12345678", start_datetime: "2026-12-13 08:00:00", starts_at: "2026-12-13T13:00:00Z" });
});
