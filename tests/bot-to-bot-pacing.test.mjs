import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isPacingPauseCommand, pacingCooldownMs, pacingDelayMs,
  parseBotToBotTrigger, rollTurnBudget,
} from "../apps/chat-gateway/dist/bot-to-bot-pacing.js";
import { DiscordDmAdultModeAssistant } from "../apps/chat-gateway/dist/discord-dm-adult-mode.js";

const GUILD = "111111111111111111";
const CHANNEL = "222222222222222222";
const BOT = "333333333333333333";
const OWNER = "767875979561009173";

test("pacing delay is reading time: 30s floor, 60s ceiling", () => {
  assert.equal(pacingDelayMs("What do you think, little Stella? Ready?"), 31_000); // 40 chars
  assert.equal(pacingDelayMs("x".repeat(41)), 32_000);
  assert.equal(pacingDelayMs("hi"), 31_000);
  assert.equal(pacingDelayMs("x".repeat(400)), 40_000);
  assert.equal(pacingDelayMs("x".repeat(5_000)), 60_000);
});

test("turn budget rolls 2/4/6 in thirds; cooldown follows the roll", () => {
  assert.equal(rollTurnBudget(() => 0), 2);
  assert.equal(rollTurnBudget(() => 0.34), 4);
  assert.equal(rollTurnBudget(() => 0.99), 6);
  assert.equal(pacingCooldownMs(2), 10 * 60_000);
  assert.equal(pacingCooldownMs(4), 15 * 60_000);
  assert.equal(pacingCooldownMs(6), 20 * 60_000);
});

test("bot trigger: name/reply only, never commands or aliases", () => {
  // External bot calls a sister by name anywhere, or by reply.
  assert.equal(parseBotToBotTrigger(
    { text: "isn't that right athena", username: "Scarlett" }).persona, "Athena");
  assert.equal(parseBotToBotTrigger(
    { text: "and another thing", username: "Scarlett",
      replyTo: { authorUsername: "Stella", authorIsBot: true } }).persona, "Stella");
  assert.equal(parseBotToBotTrigger(
    { text: "hey @spmt", username: "Scarlett" }).persona, "Stella");
  // Commands and casual bot chatter never trigger.
  assert.equal(parseBotToBotTrigger({ text: "!img athena", username: "Scarlett" }), undefined);
  assert.equal(parseBotToBotTrigger({ text: "just chatting", username: "Scarlett" }), undefined);
  // Our own sister: direct address only, casual mention is not a call.
  assert.equal(parseBotToBotTrigger(
    { text: "What do you think, little Stella? Ready?", username: "Athena" }).persona, "Stella");
  assert.equal(parseBotToBotTrigger(
    { text: "Stella handles the big picture around here.", username: "Athena" }), undefined);
  assert.equal(parseBotToBotTrigger(
    { text: "🏒 Athena passes to Stella — lounge is her kind of thing…", username: "Athena" }),
    undefined, "puck pass is a handoff, not a call");
  // A sister never answers herself.
  assert.equal(parseBotToBotTrigger(
    { text: "Athena, ready?", username: "Athena" }), undefined);
});

test("pause command shapes", () => {
  assert.equal(isPacingPauseCommand("pause"), true);
  assert.equal(isPacingPauseCommand("Athena, stop"), true);
  assert.equal(isPacingPauseCommand("hey stella pause please"), true);
  assert.equal(isPacingPauseCommand("don't pause the music"), false);
});

function fakeStore() {
  const values = new Map();
  return { enabled: true, load: async (k) => values.get(k) ?? null,
    save: (k, v) => values.set(k, v), saveNow: async (k, v) => values.set(k, v), values };
}
const jsonResponse = (status, body) => new Response(JSON.stringify(body),
  { status, headers: { "content-type": "application/json" } });

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "apollo-pacing-"));
  const calls = [];
  const invocations = [];
  const scheduled = [];
  const assistant = new DiscordDmAdultModeAssistant({
    client: {
      async invokeCommunityAssistant(tenantId, input, key) {
        invocations.push({ tenantId, input, key });
        return { status: "accepted", jobId: `job-${invocations.length}` };
      },
      async getExecutionJob() {
        return { billedUserId: "provider:discord:888888888888888888",
          state: "succeeded", result: { text: "Paced answer.", provider: "cloudflare" } };
      },
    },
    databasePath: join(directory, "chat.sqlite"),
    resolveIdentity: async () => { throw new Error("not linked"); },
    sender: { provider: "discord", async send() { return { providerMessageId: "sent" }; } },
    pollMs: 1,
    discordBotToken: "test-bot-token",
    devStore: fakeStore(),
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method ?? "GET",
        body: init.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined });
      return jsonResponse(200, { id: "555555555555555555" });
    },
    scope: "public",
    botDiscordUserId: BOT,
    pacingRandom: () => 0, // budget 2
    pacingSchedule: (fn, ms) => { scheduled.push({ fn, ms }); return setTimeout(() => {}, 60_000); },
  });
  return { directory, assistant, calls, invocations, scheduled,
    close: async () => { assistant.close(); await rm(directory, { recursive: true, force: true }); } };
}
const msg = (text, overrides = {}) => ({
  schemaVersion: 1, tenantId: "spacemountainlive", provider: "discord",
  connectionId: "apollo-shared-discord-bot", channelId: CHANNEL, guildId: GUILD,
  messageId: "666666666666666660", text, occurredAt: new Date().toISOString(),
  providerUserId: "777777777777777777", username: "someone", displayName: "Someone",
  isBot: false, roles: ["member"], mentions: [], ...overrides,
});
const botMsg = (text, overrides = {}) => msg(text, {
  isBot: true, username: "Athena", displayName: "Athena",
  providerUserId: "888888888888888888", ...overrides,
});

test("seeded exchange: bot reply waits reading time, budget then cooldown", async () => {
  const f = await fixture();
  try {
    // Unseeded bot call: nothing.
    f.assistant.observePublic(botMsg("What do you think, Stella?",
      { messageId: "666666666666666661" }));
    assert.equal(f.scheduled.length, 0);
    // Human seeds.
    f.assistant.observePublic(msg("Athena, ask Stella what she thinks",
      { messageId: "666666666666666662" }));
    // Athena calls Stella directly: scheduled at reading time, not instant.
    f.assistant.observePublic(botMsg("What do you think, little Stella? Ready?",
      { messageId: "666666666666666663" }));
    assert.equal(f.scheduled.length, 1);
    assert.equal(f.scheduled[0].ms, 31_000);
    assert.equal(f.invocations.length, 0, "no instant bot reply");
    // Human speaking during the delay cancels it.
    f.assistant.observePublic(msg("wait, quick question first",
      { messageId: "666666666666666664" }));
    f.scheduled[0].fn();
    await f.assistant.whenIdle();
    assert.equal(f.invocations.length, 0, "cancelled pending reply never posts");
    // Fresh seed, two paced turns (budget 2), then cooldown blocks a third.
    f.assistant.observePublic(msg("Stella, continue", { messageId: "666666666666666665" }));
    f.assistant.observePublic(botMsg("Athena, ready?", { username: "Stella",
      messageId: "666666666666666666" }));
    assert.equal(f.scheduled.length, 2);
    f.scheduled[1].fn();
    await f.assistant.whenIdle();
    assert.equal(f.invocations.length, 1);
    assert.match(f.invocations[0].input.message, /bot-to-bot message from Stella calling Athena/);
    assert.equal(f.invocations[0].input.presentation.displayName, "Athena");
    f.assistant.observePublic(botMsg("What do you think, Stella?",
      { messageId: "666666666666666667" }));
    assert.equal(f.scheduled.length, 3);
    f.scheduled[2].fn();
    await f.assistant.whenIdle();
    assert.equal(f.invocations.length, 2);
    // Budget spent: cooldown, further bot calls are ignored.
    f.assistant.observePublic(botMsg("Athena, ready?", { username: "Stella",
      messageId: "666666666666666668" }));
    assert.equal(f.scheduled.length, 3, "cooldown blocks bot-to-bot");
    // Source bot messages are never deleted by the reply path.
    assert.equal(f.calls.some((c) => c.method === "DELETE"), false);
  } finally { await f.close(); }
});

test("owner pause cancels pending and starts cooldown; viewer pause does not", async () => {
  const f = await fixture();
  try {
    f.assistant.observePublic(msg("Athena, go", { messageId: "666666666666666670" }));
    f.assistant.observePublic(botMsg("Stella, ready?", { messageId: "666666666666666671" }));
    assert.equal(f.scheduled.length, 1);
    // Owner pause.
    f.assistant.observePublic(msg("pause", { messageId: "666666666666666672",
      providerUserId: OWNER, username: "mtman1987" }));
    f.scheduled[0].fn();
    await f.assistant.whenIdle();
    assert.equal(f.invocations.length, 0);
    // Cooldown: bot call ignored until a human reseeds.
    f.assistant.observePublic(botMsg("Stella, ready?", { messageId: "666666666666666673" }));
    assert.equal(f.scheduled.length, 1);
    f.assistant.observePublic(msg("Athena, continue", { messageId: "666666666666666674" }));
    f.assistant.observePublic(botMsg("Stella, ready?", { messageId: "666666666666666675" }));
    assert.equal(f.scheduled.length, 2, "human reseed ends cooldown");
  } finally { await f.close(); }
});
