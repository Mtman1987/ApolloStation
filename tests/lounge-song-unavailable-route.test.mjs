import assert from "node:assert/strict";
import test from "node:test";
import {
  LOUNGE_SONG_UNAVAILABLE_PATH,
  LoungeSongUnavailableRoute,
  loungeSongUnavailableText,
  startLoungeSongUnavailableServer,
} from "../apps/chat-gateway/dist/lounge-song-unavailable-route.js";

const connection = {
  tenantId: "spacemountainlive",
  provider: "twitch",
  connectionId: "twitch-main",
  channelId: "spacemountainlive",
  desired: true,
};

async function withServer(route, run) {
  const server = startLoungeSongUnavailableServer(route, 0);
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

test("donor wire shape: POST {title} with Bearer worker credential posts one lounge notice", async () => {
  const sent = [];
  const route = new LoungeSongUnavailableRoute({
    secret: "worker-secret",
    connections: [connection],
    send: async (message) => { sent.push(message); },
    nowMs: () => 1_700_000_000_000,
  });
  await withServer(route, async (origin) => {
    const response = await fetch(origin + LOUNGE_SONG_UNAVAILABLE_PATH, {
      method: "POST",
      headers: { Authorization: "Bearer worker-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Never Gonna Give You Up" }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, delivered: true });
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].provider, "twitch");
  assert.equal(sent[0].channelId, "spacemountainlive");
  assert.match(sent[0].text, /Never Gonna Give You Up/);
  assert.match(sent[0].text, /unavailable/);
});

test("wrong or missing Bearer credential is refused and sends nothing", async () => {
  const sent = [];
  const route = new LoungeSongUnavailableRoute({
    secret: "worker-secret",
    connections: [connection],
    send: async (message) => { sent.push(message); },
  });
  await withServer(route, async (origin) => {
    for (const headers of [{}, { Authorization: "Bearer wrong" }]) {
      const response = await fetch(origin + LOUNGE_SONG_UNAVAILABLE_PATH, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "x" }),
      });
      assert.equal(response.status, 401);
    }
  });
  assert.equal(sent.length, 0);
});

test("second notice inside 10 minutes is throttled, later notice sends", async () => {
  const sent = [];
  let now = 1_700_000_000_000;
  const route = new LoungeSongUnavailableRoute({
    secret: "worker-secret",
    connections: [connection],
    send: async (message) => { sent.push(message); },
    nowMs: () => now,
  });
  await withServer(route, async (origin) => {
    const post = () => fetch(origin + LOUNGE_SONG_UNAVAILABLE_PATH, {
      method: "POST",
      headers: { Authorization: "Bearer worker-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Song" }),
    });
    assert.equal((await (await post()).json()).delivered, true);
    const throttled = await (await post()).json();
    assert.deepEqual(throttled, { ok: true, delivered: false, reason: "throttled" });
    now += 10 * 60_000;
    assert.equal((await (await post()).json()).delivered, true);
  });
  assert.equal(sent.length, 2);
});

test("unconfigured secret and missing lounge connection fail closed", async () => {
  const noSecret = new LoungeSongUnavailableRoute({
    secret: "",
    connections: [connection],
    send: async () => {},
  });
  await withServer(noSecret, async (origin) => {
    const response = await fetch(origin + LOUNGE_SONG_UNAVAILABLE_PATH, {
      method: "POST",
      headers: { Authorization: "Bearer anything", "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Song" }),
    });
    assert.equal(response.status, 503);
  });
  const noConnection = new LoungeSongUnavailableRoute({
    secret: "worker-secret",
    connections: [],
    send: async () => {},
  });
  await withServer(noConnection, async (origin) => {
    const response = await fetch(origin + LOUNGE_SONG_UNAVAILABLE_PATH, {
      method: "POST",
      headers: { Authorization: "Bearer worker-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Song" }),
    });
    assert.equal(response.status, 503);
  });
});

test("title is cleaned and bounded in the notice text", () => {
  const text = loungeSongUnavailableText("a\nb  " + "x".repeat(200));
  assert.ok(!text.includes("\n"));
  assert.ok(text.length < 260);
  assert.match(loungeSongUnavailableText(""), /a requested song is unavailable/);
});
