import { strict as assert } from "node:assert";
import { test } from "node:test";
import { isOpenPath } from "./open-paths";

test("the player surface and its media stay open: the screen token gates them", () => {
  for (const path of [
    "/player", "/player.css", "/player.js", "/api/player/plan", "/api/player/heartbeat",
    "/api/player/media/12/file", "/api/player/media/12/page/3", "/api/player/takeover/x",
    "/assets/fonts/x.woff2", "/healthz",
  ]) assert.equal(isOpenPath(path), true, path);
});

test("everything staff use needs the hub's signature", () => {
  for (const path of [
    "/", "/index.html", "/app.js", "/api/me", "/api/settings", "/api/power", "/api/power/samsung",
    "/api/play-now", "/api/playlists", "/api/screens", "/api/media", "/api/permissions", "/assets/grmc.css",
  ]) assert.equal(isOpenPath(path), false, path);
});
