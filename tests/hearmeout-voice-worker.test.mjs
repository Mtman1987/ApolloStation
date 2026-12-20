import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("lean voice worker: bridge+persona only, no Twitch/Chromium/ffmpeg deps", () => {
  const pkg = JSON.parse(read("services/hearmeout-voice/package.json"));
  const deps = Object.keys(pkg.dependencies);
  for (const banned of ["playwright", "puppeteer", "youtubei.js", "tmi.js", "express", "cors", "dotenv"]) {
    assert.ok(!deps.includes(banned), `${banned} must not ship in the voice worker`);
  }
  for (const needed of ["discord.js", "@discordjs/voice", "@discordjs/opus", "@livekit/rtc-node", "prism-media"]) {
    assert.ok(deps.includes(needed), `${needed} required for the Discord bridge`);
  }
});

test("voice worker is loopback, credential-authed, lazy-loaded", () => {
  const server = read("services/hearmeout-voice/server.mjs");
  assert.match(server, /server\.listen\(PORT, "127\.0\.0\.1"/);
  assert.match(server, /HEARMEOUT_WORKER_CREDENTIAL/);
  assert.match(server, /timingSafeEqual/);
  // Native bridge/persona modules load on first use, not at boot.
  assert.match(server, /function loadBridge\(\)/);
  assert.ok(!/^const .*discord-voice-bridge/m.test(server));
  assert.match(server, /\/voice-bridge/);
  assert.match(server, /\/persona\/speak/);
  assert.ok(!/twitch/i.test(server.replace(/No Twitch[^\n]*/g, "")));
});

test("supervisor self-provisions loopback bridge from existing secrets", () => {
  const start = read("scripts/hostless/start-node.mjs");
  assert.match(start, /services\/hearmeout-voice\/server\.mjs/);
  assert.match(start, /HEARMEOUT_VOICE_BRIDGE_ORIGIN: `http:\/\/127\.0\.0\.1:/);
  assert.match(start, /--max-old-space-size=128/);
  const adapter = read("apps/hearmeout/src/legacy-worker-adapter.ts");
  assert.match(adapter, /loopback HTTP/);
});

test("env sync + folder deploy carry LiveKit and voice deps to node2", () => {
  const sync = read(".github/workflows/hostless-env-sync.yml");
  for (const name of ["APOLLO_RUNTIME_NODE2_LIVEKIT_URL", "APOLLO_RUNTIME_NODE2_LIVEKIT_API_KEY", "APOLLO_RUNTIME_NODE2_LIVEKIT_API_SECRET"]) {
    assert.ok(sync.includes(name), `${name} missing from env sync`);
  }
  const deploy = read(".github/workflows/hostless-folder-deploy.yml");
  // Voice deps must NOT bundle into the tar (upload limit); worker
  // installs them lazily to /tmp on first bridge start.
  assert.ok(!deploy.includes("--prefix services/hearmeout-voice"));
  const server = read("services/hearmeout-voice/server.mjs");
  assert.match(server, /ensureDeps/);
  assert.match(server, /\/tmp\/hearmeout-voice-deps/);
});
