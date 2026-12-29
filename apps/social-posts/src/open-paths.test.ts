import { strict as assert } from "node:assert";
import { test } from "node:test";
import { isOpenPath } from "./open-paths";

test("the token-gated paths stay open", () => {
  for (const path of [
    "/mcp/abc", "/ical/abc/capture.ics", "/ical/abc/posts.ics", "/.well-known/oauth-authorization-server", "/healthz",
  ]) assert.equal(isOpenPath(path), true, path);
});

test("everything staff use needs the hub's signature", () => {
  for (const path of [
    "/", "/index.html", "/pipeline.js", "/api/me", "/api/settings", "/api/mcp", "/api/mcp/reset",
    "/api/pipeline/ical", "/api/youtube/connect", "/mcp", "/assets/grmc.css",
    // The Grace Notes contributor pages are gone: an old /gn/ link goes through the hub sign-in like anything else.
    "/gn/abc", "/gn/abc/api/view", "/gn", "/api/gracenotes/issues",
  ]) assert.equal(isOpenPath(path), false, path);
});
