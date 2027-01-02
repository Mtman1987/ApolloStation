import assert from "node:assert/strict";
import test from "node:test";
import {
  LOUNGE_COMMAND_DIRECTORY,
  LoungeCommandTable,
  createLoungeCommandConsumer,
  isLoungeMod,
  parseDiscordChatEnvelope,
  parseLoungeCommand,
} from "../apps/chat-gateway/dist/index.js";

// Discord-shaped payloads only: no DM reading, no channel spam. The live
// bot identity is probed separately (discord-probe workflow, status only).
const connection = {
  schemaVersion: 1, tenantId: "spacemountainlive", provider: "discord",
  connectionId: "discord-main", channelId: "111222333444555666",
  providerAccountId: "999888777666555444", desired: true,
};
let seq = 0;
const discordMessage = (content, extra = {}) => parseDiscordChatEnvelope({
  id: String(1_000_000 + ++seq),
  channel_id: connection.channelId,
  guild_id: "123456789012345678",
  content,
  timestamp: "2026-12-16T19:00:00.000Z",
  author: { id: "767875979561009173", username: "mtman1987", global_name: "MT", bot: false },
  member: { roles: [], permissions: "0" },
  mentions: [],
  ...extra,
}, connection);
const toMessage = (envelope, extra = {}) => ({
  tenantId: envelope.tenantId, provider: envelope.provider, connectionId: envelope.connectionId,
  channelId: envelope.channelId, guildId: envelope.guildId, messageId: envelope.messageId,
  text: envelope.text, occurredAt: envelope.occurredAt,
  actor: {
    providerUserId: envelope.providerUserId, username: envelope.username,
    displayName: envelope.displayName, isBot: envelope.isBot, roles: envelope.roles,
    ...(extra.canonicalUserId ? { canonicalUserId: extra.canonicalUserId } : {}),
  },
  mentions: envelope.mentions,
});

function fixture(randomValues = [0.1]) {
  let saved = null;
  let tick = Date.UTC(2026, 11, 16, 19, 0, 0);
  const table = new LoungeCommandTable({
    store: { persistent: true, load: async () => saved, save: (state) => { saved = structuredClone(state); } },
    xp: {
      getXpWallet: async () => ({ lifetimeXp: 182648, spendableXp: 5000, level: 42, rank: 1 }),
      getXpLeaderboard: async () => [{ userId: "mt", displayName: "MT", lifetimeXp: 182648 }],
    },
    random: () => randomValues.shift() ?? 0.1,
    nowMs: () => tick,
    startedAtMs: tick - 90 * 60_000,
  });
  return { table, saved: () => saved, advance: (ms) => { tick += ms; } };
}

test("Discord payload parses; permission bits normalize to moderator role", () => {
  const member = discordMessage("!hug");
  assert.equal(member.provider, "discord");
  assert.deepEqual(member.roles, ["member"]);
  const mod = discordMessage("!brb", { member: { roles: [], permissions: String(1n << 40n) } });
  assert.ok(mod.roles.includes("moderator"));
  assert.equal(isLoungeMod({ providerUserId: "x", username: "x", roles: mod.roles }), true);
  assert.equal(isLoungeMod({ providerUserId: "x", username: "x", roles: ["member"] }, ["x"]), true);
  assert.equal(parseLoungeCommand("hello"), undefined);
});

test("social, utility, directory, uptime, lurk, AI-waiting commands", async () => {
  const { table } = fixture();
  const directoryIndex = await table.handle(toMessage(discordMessage("!commands")));
  assert.ok(directoryIndex.length <= 480);
  assert.match(directoryIndex, /Use !commands <number> for that category/);
  for (const row of LOUNGE_COMMAND_DIRECTORY) {
    assert.ok(directoryIndex.includes(row.category), `directory index names ${row.category}`);
    const number = row.category.split(" ")[0];
    const reply = await table.handle(toMessage(discordMessage(`!commands ${number}`)));
    assert.equal(reply, `${row.category}: ${row.commands.join(", ")}`);
    assert.ok(reply.length <= 480, `${row.category} fits the reply limit`);
  }
  for (const invalid of ["!commands 5", "!commands 9", "!commands nope"]) {
    assert.equal(await table.handle(toMessage(discordMessage(invalid))), directoryIndex);
  }
  assert.match(await table.handle(toMessage(discordMessage("!hug", {
    mentions: [{ id: "222", username: "lainee" }], content: "!hug <@222>",
  }))), /hugs @lainee/);
  assert.match(await table.handle(toMessage(discordMessage("!boop"))), /boop/);
  assert.match(await table.handle(toMessage(discordMessage("!uptime"))), /up 1h 30m/);
  assert.match(await table.handle(toMessage(discordMessage("!lurk"))), /lurking/);
  assert.match(await table.handle(toMessage(discordMessage("!unlurk"))), /back/);
  assert.match(await table.handle(toMessage(discordMessage("!img a mountain"))), /waiting on its image lane/);
  assert.match(await table.handle(toMessage(discordMessage("!t es hello"))), /waiting on a verified AI key/);
  assert.match(await table.handle(toMessage(discordMessage("!say hello"))), /waiting on its TTS lane/);
  assert.equal(await table.handle(toMessage(discordMessage("!sr never gonna"))), undefined);
});

test("points: live XP readout, check-in payout, replay never double-counts", async () => {
  const { table, saved } = fixture();
  const checkin = toMessage(discordMessage("!checkin"), { canonicalUserId: "mt" });
  assert.match(await table.handle(checkin), /\+100 lounge points \(balance 100\)/);
  // Exact replay of the same provider message: same reply, no second payout.
  assert.match(await table.handle(checkin), /balance 100/);
  assert.equal(Object.values(saved().balances)[0].balance, 100);
  assert.match(await table.handle(toMessage(discordMessage("!checkin"), { canonicalUserId: "mt" })), /already checked in/);
  const points = await table.handle(toMessage(discordMessage("!points"), { canonicalUserId: "mt" }));
  assert.match(points, /100 lounge points\. SPMT XP: 182,648 lifetime, 5,000 spendable, level 42, rank #1/);
  assert.match(await table.handle(toMessage(discordMessage("!xpleader"))), /MT 182,648/);
  assert.match(await table.handle(toMessage(discordMessage("!pleader"))), /MT 100/);
});

test("gamble/roll/double/coinflip pure logic on lounge points", async () => {
  const { table } = fixture([0.01, 0.99, 0.9, 0.1]);
  await table.handle(toMessage(discordMessage("!checkin")));
  // roll 2/100 -> jackpot x2 on 50
  assert.match(await table.handle(toMessage(discordMessage("!gamble 50"))), /JACKPOT.*won 100.*Balance 200/);
  // roll 100/100 -> lose the double (100)
  assert.match(await table.handle(toMessage(discordMessage("!double"))), /lost 100.*Balance 100/);
  // die 6 -> win wager
  assert.match(await table.handle(toMessage(discordMessage("!roll 10"))), /rolled a 6 and won 10.*Balance 110/);
  // coin heads, picked heads, wager 10 -> win
  assert.match(await table.handle(toMessage(discordMessage("!coinflip heads 10"))), /landed heads.*won 10.*Balance 120/);
  assert.match(await table.handle(toMessage(discordMessage("!gamble 99999"))), /only have 120/);
});

test("give/steal and mod-gated admin + raffle lifecycle", async () => {
  const { table } = fixture([0.1, 0.1]);
  await table.handle(toMessage(discordMessage("!checkin")));
  const give = discordMessage("!givepoints <@222> 30", { mentions: [{ id: "222", username: "lainee" }] });
  assert.match(await table.handle(toMessage(give)), /gave 30 lounge points to @lainee/);
  // Non-mod admin is refused; Discord mod permission bits allow it.
  assert.match(await table.handle(toMessage(discordMessage("!addpoints <@222> 1000", {
    mentions: [{ id: "222", username: "lainee" }],
  }))), /only mods/);
  const modMsg = (content, extra = {}) => toMessage(discordMessage(content, {
    member: { roles: [], permissions: "8" }, ...extra,
  }));
  assert.match(await table.handle(modMsg("!raffleopen 500")), /Raffle open! Prize 500/);
  assert.match(await table.handle(toMessage(discordMessage("!tickets 2"))), /bought 2 raffle ticket\(s\) for 20.*Total tickets: 2/);
  assert.match(await table.handle(toMessage(discordMessage("!raffle"))), /2 ticket\(s\) in/);
  assert.match(await table.handle(modMsg("!raffledraw")), /Raffle winner: @MT takes 500/);
  assert.match(await table.handle(modMsg("!mode gamble off")), /mode gamble is now OFF/);
  assert.match(await table.handle(modMsg("!brb")), /quick break/);
  assert.match(await table.handle(modMsg("!back")), /We're back/);
});

test("!t translates through the verified Venice lane when wired", async () => {
  const table = new LoungeCommandTable({
    store: { persistent: false, load: async () => null, save: () => undefined },
    aiTranslate: async (text) => `translated:${text}`,
  });
  assert.match(await table.handle(toMessage(discordMessage("!t es hello chat"))), /@MT: translated:es hello chat/);
});

test("mod control commands forward to Node 1 media ingress, ignore keeps mention id", async () => {
  const forwarded = [];
  const table = new LoungeCommandTable({
    store: { persistent: false, load: async () => null, save: () => undefined },
    forwardMedia: async (_message, text) => { forwarded.push(text); return `node1:${text}`; },
  });
  const modMsg = (content, extra = {}) => toMessage(discordMessage(content, {
    member: { roles: [], permissions: "8" }, ...extra,
  }));
  assert.equal(await table.handle(modMsg("!layout spotlight")), "node1:!layout spotlight");
  assert.equal(await table.handle(modMsg("!vol music 40")), "node1:!vol music 40");
  assert.equal(await table.handle(modMsg("!pause all")), "node1:!pause all");
  assert.equal(await table.handle(modMsg("!ignore <@222>", { mentions: [{ id: "222", username: "troll" }] })), "node1:!ignore 222");
  assert.deepEqual(forwarded, ["!layout spotlight", "!vol music 40", "!pause all", "!ignore 222"]);
  assert.match(await table.handle(toMessage(discordMessage("!commands 8"))), /!layout.*!vol.*!ignore/);
});

test("consumer gates Twitch off until bot OAuth switch flips", async () => {
  const sent = [];
  const consumer = createLoungeCommandConsumer({
    store: { persistent: false, load: async () => null, save: () => undefined },
    send: async (message) => { sent.push(message); },
  });
  const discord = toMessage(discordMessage("!hug"));
  assert.equal(consumer.accepts(discord), true);
  assert.equal(consumer.accepts({ ...discord, provider: "twitch" }), false);
  await consumer.deliver({ deliveryId: "d1", message: discord });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /hug/);
});
