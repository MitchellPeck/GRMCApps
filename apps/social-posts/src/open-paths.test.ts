import { strict as assert } from "node:assert";
import { test } from "node:test";
import { isOpenPath } from "./open-paths";

test("the token-gated paths stay open", () => {
  for (const path of [
    "/mcp/abc", "/ical/abc/capture.ics", "/ical/abc/posts.ics", "/gn/abc", "/gn/abc/", "/gn/abc/api/view",
    "/gn/_/contributor.js", "/gn/_/fonts/x.woff2", "/.well-known/oauth-authorization-server", "/healthz",
  ]) assert.equal(isOpenPath(path), true, path);
});

test("everything staff use needs the hub's signature", () => {
  for (const path of [
    "/", "/index.html", "/pipeline.js", "/api/me", "/api/settings", "/api/mcp", "/api/mcp/reset",
    "/api/gracenotes/issues", "/api/pipeline/ical", "/api/youtube/connect", "/mcp", "/gn", "/assets/grmc.css",
  ]) assert.equal(isOpenPath(path), false, path);
});
