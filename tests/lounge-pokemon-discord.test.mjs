import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  LOUNGE_POKEMON_SET, LoungeCommandTable, parseNaturalLoungeCommand,
} from "../apps/chat-gateway/dist/index.js";
import { DshLoungeMediaLanes, normalizeDiscordCommand } from "../apps/discord-stream-hub/dist/lounge-media-lanes.js";

// Wave 2C (#8 Pokémon lean + #19 Discord natural/media lanes).
// Discord-shaped payloads only: no DM reading, no channel spam.
let seq = 0;
const msg = (text, extra = {}) => ({
  tenantId: "spacemountainlive", provider: "discord", connectionId: "discord-main",
  channelId: "111222333444555666", guildId: "123456789012345678",
  messageId: String(2_000_000 + ++seq), text, occurredAt: "2026-12-16T19:30:00.000Z",
  actor: { providerUserId: "767875979561009173", username: "mtman1987", displayName: "MT", isBot: false, roles: [] },
  mentions: [], ...extra,
});
const rival = {
  actor: { providerUserId: "222333444555666777", username: "rival", displayName: "Rival", isBot: false, roles: [] },
};
const mentionRival = { mentions: [{ token: "<@222333444555666777>", providerUserId: "222333444555666777", username: "rival" }] };
const mentionMt = { mentions: [{ token: "<@767875979561009173>", providerUserId: "767875979561009173", username: "mtman1987" }] };

function fixture(randomValues = [0.1]) {
  let saved = null;
  const forwarded = [];
  const table = new LoungeCommandTable({
    store: { persistent: true, load: async () => saved, save: (s) => { saved = structuredClone(s); } },
    random: () => randomValues.shift() ?? 0.1,
    nowMs: () => Date.UTC(2026, 11, 16, 19, 30),
    forwardMedia: async (_m, text) => { forwarded.push(text); return text.startsWith("!sr") ? "Queued in the Lounge." : "featured"; },
  });
  return { table, saved: () => saved, forwarded };
}

test("trimmed set stays lean (36 cards, no dataset port)", () => {
  assert.equal(LOUNGE_POKEMON_SET.length, 36);
  assert.equal(LOUNGE_POKEMON_SET.filter((c) => c.rarity === "holo").length, 3);
});

test("pack: first free, then 50 pts, idempotent replay, showcase forwarded", async () => {
  const { table, forwarded } = fixture();
  const first = await table.handle(msg("!pack"));
  assert.match(first, /first pack free/);
  assert.match(first, /Collection: 5 cards/);
  const replayId = "fixed-pack-id";
  const paid1 = await table.handle(msg("!pack", { messageId: replayId }));
  assert.match(paid1, /you have 0|a pack costs 50/); // no points yet
  await table.handle(msg("!checkin"));
  const paid2 = await table.handle(msg("!pack"));
  assert.match(paid2, /-50 pts, balance 50/);
  const again = await table.handle(msg("!pack", { messageId: replayId }));
  assert.equal(again, paid1); // replay returns original, no double charge
  assert.ok(forwarded.some((t) => t.startsWith("!showcase ")));
});

test("collection/show/deck read back owned cards", async () => {
  const { table } = fixture([0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1]);
  await table.handle(msg("!pack"));
  assert.match(await table.handle(msg("!collection")), /5 cards, \d+\/36 unique/);
  const saved = await table.handle(msg("!deck"));
  assert.match(saved, /deck \(auto top 3\)/);
  assert.match(await table.handle(msg("!show Charizard")), /don't own Charizard yet/);
});

test("trade offer/accept swaps cards; battle pays winner and cools down", async () => {
  const { table, saved } = fixture([...Array(10).fill(0.1), ...Array(5).fill([0.7, 0.5]).flat()]);
  await table.handle(msg("!pack"));
  await table.handle(msg("!pack", rival));
  const mine = Object.keys(saved().pokemon.trainers["discord:767875979561009173"].cards)[0];
  const theirs = Object.keys(saved().pokemon.trainers["discord:222333444555666777"].cards)
    .find((id) => id !== mine);
  const name = (id) => LOUNGE_POKEMON_SET.find((c) => c.id === id).name;
  assert.match(
    await table.handle(msg(`!trade @rival ${name(mine)} for ${name(theirs)}`, mentionRival)),
    /offers .* reply !trade accept/);
  assert.match(await table.handle(msg("!trade accept", rival)), /Trade complete/);
  assert.ok(saved().pokemon.trainers["discord:767875979561009173"].cards[theirs] > 0);
  assert.match(await table.handle(msg("!battle @rival", mentionRival)), /Battle!.*wins \+15 pts/);
  assert.match(await table.handle(msg("!battle @rival", mentionRival)), /battle cooldown/);
  assert.match(await table.handle(msg("!battle @mtman1987", mentionMt)), /Usage: !battle/);
});

test("Discord natural commands map to the table; mosaic stays Nebula's", async () => {
  assert.deepEqual(parseNaturalLoungeCommand("Stella, open a pack"), { command: "pack", args: [] });
  assert.deepEqual(parseNaturalLoungeCommand("spmt my points"), { command: "points", args: [] });
  assert.equal(parseNaturalLoungeCommand("spmt mosaic sunset"), undefined);
  assert.equal(parseNaturalLoungeCommand("just chatting"), undefined);
  const { table } = fixture();
  assert.match(await table.handle(msg("Stella, open a pack")), /opened a pack/);
  assert.match(await table.handle(msg("Stella, who's online?".replace("?", ""))), /Nobody has !lurk-ed/);
  await table.handle(msg("!lurk"));
  assert.match(await table.handle(msg("!online")), /Hanging out in the Lounge: MT/);
});

test("media commands forward to Node 1 ingress; unconfigured degrades honestly", async () => {
  const { table, forwarded } = fixture();
  assert.equal(await table.handle(msg("!sr https://youtu.be/dQw4w9WgXcQ")), "Queued in the Lounge.");
  assert.match(forwarded[0], /^!sr https:\/\/youtu\.be\//);
  const bare = new LoungeCommandTable({
    store: { persistent: false, load: async () => null, save: () => undefined },
  });
  // No forwarder configured => media commands are not claimed at all.
  assert.equal(await bare.handle(msg("!votebump somecreator")), undefined);
  const failing = new LoungeCommandTable({
    store: { persistent: false, load: async () => null, save: () => undefined },
    forwardMedia: async () => undefined,
  });
  assert.match(await failing.handle(msg("!votebump somecreator")), /waiting on its Node 1 command credential/);
});

test("DSH showcase ingress stores featured card for overlay rotation", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-lounge-pokemon-"));
  const lanes = new DshLoungeMediaLanes({
    databasePath: join(dir, "lanes.sqlite"), devStore: false,
    commandCredential: "test-command-credential-123456",
  });
  t.after(() => { lanes.close(); rmSync(dir, { recursive: true, force: true }); });
  const cmd = normalizeDiscordCommand({
    content: "!showcase charizard|Charizard|holo|MT",
    author: { id: "111", username: "chat-gateway" },
  });
  const result = lanes.handleCommand(cmd);
  assert.equal(result.ok, true);
  assert.equal(result.state.pokemon.featured.cardName, "Charizard");
  assert.equal(lanes.view("spacemountainlive").pokemon.featured.ownerName, "MT");
  const bad = lanes.handleCommand(normalizeDiscordCommand({
    content: "!showcase <script>|x|holo|MT", author: { id: "111", username: "x" },
  }));
  assert.equal(bad.ok, false);
});
