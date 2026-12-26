import assert from "node:assert/strict";
import test from "node:test";
import { createSpaceMountainWebHost } from "../apps/spacemountain-web/dist/server.js";

// Donor OBS browser-source paths from STREAMWEAVER_OVERLAYS must serve the
// existing transparent widget renderer instead of 404. Tenant data remains
// on the opaque /o/<grant> gateway; the bare legacy path polls empty.
const ROUTES = [
  ["/tts-player", "tts-player"], ["/partner-checkin", "checkin"],
  ["/pokemon-pack-overlay", "pokemon-pack"], ["/pokemon-collection-overlay", "pokemon-collection"],
  ["/pokemon-trade-overlay", "pokemon-trade"], ["/gym-battle-overlay", "gym-battle"],
  ["/gamble-overlay", "gamble"], ["/classic-gamble-overlay", "classic-gamble"],
  ["/overlay/leaderboard", "leaderboard"], ["/shoutout-player", "shoutout-player"],
  ["/brb-player", "brb-player"], ["/overlay/avatar", "avatar"],
];

test("donor StreamWeaver overlay browser-source paths serve transparent widgets", async () => {
  const web = createSpaceMountainWebHost({ spmtOrigin: "http://127.0.0.1:9", host: "127.0.0.1", port: 0 });
  await web.listen();
  const base = `http://127.0.0.1:${web.server.address().port}`;
  try {
    for (const [path, widget] of ROUTES) {
      const page = await fetch(base + path);
      assert.equal(page.status, 200, path);
      assert.match(page.headers.get("content-type"), /text\/html/);
      const body = await page.text();
      assert.match(body, new RegExp(`data-widget="${widget}"`), path);
      assert.match(body, /background:transparent/, path);
      const poll = await fetch(base + path, { headers: { accept: "application/json" } });
      assert.equal(poll.status, 200, path);
      const snapshot = await poll.json();
      assert.equal(snapshot.schemaVersion, 1, path);
      assert.deepEqual(snapshot.items, [], path);
      const head = await fetch(base + path, { method: "HEAD" });
      assert.equal(head.status, 200, path);
      assert.equal(await head.text(), "", path);
    }
    assert.equal((await fetch(base + "/overlay/unknown-widget")).status, 404);
    assert.equal((await fetch(base + "/tts-player", { method: "POST" })).status, 404);
  } finally { await web.close(); }
});
