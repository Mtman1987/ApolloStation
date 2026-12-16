import test from "node:test";
import assert from "node:assert/strict";
import { createLoungeMonitor } from "../scripts/hostless/lounge-watchdog-monitor.mjs";

const silent = { info: () => {}, warn: () => {} };

function fakeFetch(routes) {
  return async (url) => {
    const route = routes.find(([match]) => String(url).includes(match));
    if (!route) throw new Error("unexpected url " + url);
    const [, status, body] = route;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    };
  };
}

test("monitor reports source-ready and twitch live without acting", async () => {
  const seen = [];
  const monitor = createLoungeMonitor({
    log: silent,
    onStatus: (s) => seen.push(s),
    fetchImpl: fakeFetch([
      ["api/lounge/state", 200, { broadcast: { startedAt: "2026-12-16T19:00:00Z" }, program: { slot: { id: "community-board" } } }],
      ["overlay/lounge", 200, "<html>"],
      ["decapi.me", 200, "1 hour, 2 minutes"],
    ]),
  });
  const status = await monitor.tick();
  assert.equal(status.mode, "monitor");
  assert.equal(status.state, "source-ready");
  assert.equal(status.twitch, "live");
  assert.equal(status.programSlot, "community-board");
  assert.equal(seen.length, 1);
});

test("monitor reports degraded source and offline twitch", async () => {
  const monitor = createLoungeMonitor({
    log: silent,
    fetchImpl: fakeFetch([
      ["api/lounge/state", 502, {}],
      ["overlay/lounge", 200, "<html>"],
      ["decapi.me", 200, "spacemountainlive is offline"],
    ]),
  });
  const status = await monitor.tick();
  assert.equal(status.state, "source-degraded");
  assert.equal(status.twitch, "offline");
});

test("monitor survives fetch failures", async () => {
  const monitor = createLoungeMonitor({
    log: silent,
    fetchImpl: async () => { throw new Error("network down"); },
  });
  const status = await monitor.tick();
  assert.equal(status.state, "source-unreachable");
  assert.equal(status.twitch, "unknown");
});
