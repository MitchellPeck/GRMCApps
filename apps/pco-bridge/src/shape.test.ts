import { strict as assert } from "node:assert";
import { test } from "node:test";
import { shapeOf } from "./shape";

test("shapeOf hides values but keeps structure", () => {
  assert.deepEqual(
    shapeOf({ first_name: "Mary", email: "m@x.org", phone: "(616) 555-1234", birthdate: "1960-04-02", id: "12345",
      tags: ["a", "b", "c", "d"], active: true, x: null }),
    { first_name: "<text:4>", email: "<email>", phone: "<phone>", birthdate: "<date YYYY-MM-DD>", id: "<digits:5>",
      tags: ["<text:1>", "<text:1>", "<text:1>"], active: true, x: null }
  );
});

test("shapeOf tags other date formats and keeps numbers as a type", () => {
  assert.deepEqual(shapeOf({ d: "4/2/1960", t: "2026-12-06 09:30:00", n: 42, e: "" }),
    { d: "<date M/D/YYYY>", t: "<datetime YYYY-MM-DD HH:MM:SS>", n: "<number>", e: "" });
});

test("shapeOf keeps object keys inside arrays of objects", () => {
  assert.deepEqual(shapeOf([{ field_type: "email", value: "a@b.co" }]), [{ field_type: "<text:5>", value: "<email>" }]);
});
