// The page's side of drafting from the church website's Grace Notes: the
// source option, the issue picker and the Settings boxes. The page is plain
// JS with no build, so these read it as text.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TECHNICAL_FIELDS } from "./settings-access";

const page = readFileSync(join(__dirname, "..", "src", "public", "pipeline.js"), "utf8");

test("the website's Grace Notes can be chosen as a source, right after Mailchimp", () => {
  assert.ok(page.includes("opt('mailchimp', 'A Mailchimp newsletter', src.kind) + opt('gracenotes', 'Grace Notes (church website)', src.kind)"));
});

test("another issue can be picked from the website's list", () => {
  assert.ok(page.includes("/api/pipeline/sources/issues"));
  assert.ok(page.includes("kind: 'gracenotes', id: i.id"));
});

test("Settings has the website's address and key, locked for everyone but a hub administrator", () => {
  assert.ok(page.includes('name="siteApiUrl"'));
  assert.ok(page.includes('name="siteApiKey"'));
  assert.ok(page.includes("Only the public version is read."));
  const list = page.match(/var TECHNICAL_FIELDS = \[([\s\S]*?)\];/);
  assert.ok(list, "the page lists its technical fields");
  const names = (list![1].match(/'([A-Za-z0-9]+)'/g) || []).map((n) => n.slice(1, -1));
  assert.deepEqual(names.slice().sort(), Object.keys(TECHNICAL_FIELDS).sort(), "the page greys out exactly what the server refuses");
});
