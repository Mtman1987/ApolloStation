import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Kill-switch cover (test build): the broadcaster's !cover in their own
// Twitch chat paints the overlay page red. The trigger evaluator, the
// cover store, the page, and the routes are all pinned here in the
// source-shape style of the card-pack overlay tests; the live proof is
// the deployed page answering and the broadcaster's real command.
const module_ = await readFile(new URL("../apps/streamweaver/src/kill-switch.ts", import.meta.url), "utf8");
const webServer = await readFile(new URL("../apps/streamweaver/src/web-server.ts", import.meta.url), "utf8");
const runtime = await readFile(new URL("../apps/streamweaver/src/provider-runtime.ts", import.meta.url), "utf8");
const ingress = await readFile(new URL("../scripts/hostless/node2-ingress.mjs", import.meta.url), "utf8");

test("trigger is the broadcaster alone, in their own chat, exact words", () => {
  assert.match(module_, /export function evaluateKillSwitchTrigger/);
  assert.match(module_, /message\.provider !== "twitch"/);
  assert.match(module_, /message\.actor\.isBot/);
  assert.match(module_, /actor !== channel/);
  assert.match(module_, /text === "!cover"/);
  assert.match(module_, /text === "!uncover"/);
});

test("cover store rides the StreamWeaver database with a bounded cover", () => {
  assert.match(module_, /CREATE TABLE IF NOT EXISTS kill_switch_cover/);
  assert.match(module_, /KILL_SWITCH_COVER_MS = 10 \* 60 \* 1000/);
  assert.match(module_, /readCover\(channelId: string, nowIso: string\)/);
  assert.match(module_, /row\.coveredUntil > nowIso/);
});

test("page opens on the logo, arms on a click, polls its state", () => {
  assert.match(module_, /SPACEMOUNTAIN/);
  assert.match(module_, /Click anywhere to arm this page/);
  assert.match(module_, /classList\.add\("armed"\)/);
  assert.match(module_, /setInterval\(poll, 2000\)/);
  assert.match(module_, /body\.covered\{background:#c40000/);
  assert.match(module_, /id="dot"/);
  assert.ok(!module_.includes(".fly.dev"), "dead Fly donor host must not return");
});

test("web host serves the page and the state in both path forms", () => {
  assert.match(webServer, /from "\.\/kill-switch\.js"/);
  assert.match(webServer, /"\/overlay\/kill-switch", "\/apps\/streamweaver\/overlay\/kill-switch"/);
  assert.match(webServer, /"\/overlay\/kill-switch\/state", "\/apps\/streamweaver\/overlay\/kill-switch\/state"/);
  assert.match(webServer, /handleKillSwitchPage\(url\.searchParams\.get\("channel"\)\)/);
  assert.match(webServer, /handleKillSwitchState\(killSwitch, url\.searchParams\.get\("channel"\), new Date\(\)\.toISOString\(\)\)/);
});

test("runtime observes chat for the trigger and degrades without dying", () => {
  assert.match(runtime, /streamweaver\.kill-switch/);
  assert.match(runtime, /evaluateKillSwitchTrigger\(message\)/);
  assert.match(runtime, /new KillSwitchCoverStore\(options\.databasePath\)/);
  assert.match(runtime, /kill-switch observer failed; continuing/);
});

test("ingress keeps the kill-switch paths off Nebula", () => {
  assert.match(ingress, /path === '\/overlay\/kill-switch'/);
  assert.match(ingress, /path === '\/overlay\/kill-switch\/state'/);
});
