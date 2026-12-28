import assert from "node:assert/strict";
import test from "node:test";
import {
  DefaultStreamWeaverDonorCommandServices,
  SqliteStreamWeaverEconomyStore,
  StreamWeaverCommunityStore,
  StreamWeaverDonorWorkflowCommands,
  StreamWeaverPokemonStore,
  canonicalDonorCommandTrigger,
} from "../apps/streamweaver/dist/index.js";

function invocation(trigger, args = [], actor = {}) {
  return {
    tenantId: "tenant-a", deliveryId: `d-${trigger}-${Math.random()}`,
    command: { donorId: trigger.slice(1), trigger, family: ["!raidmessage","!settitle"].includes(trigger) ? "moderation" : trigger === "!show" ? "social" : "community", cooldownSeconds: 0 },
    canonicalTrigger: trigger, args, rawText: `${trigger} ${args.join(" ")}`,
    actor: { userId: "viewer-1", providerUserId: "tw-1", username: "viewer", displayName: "Viewer", isModerator: false, isBroadcaster: false, ...actor },
    provider: "twitch", connectionId: "main", channelId: "chat",
  };
}
function fixture(run) {
  const community = new StreamWeaverCommunityStore(":memory:");
  const economy = new SqliteStreamWeaverEconomyStore(":memory:");
  const pokemon = new StreamWeaverPokemonStore(":memory:");
  const workflow = new StreamWeaverDonorWorkflowCommands(community, economy, pokemon);
  try { return run({ community, economy, pokemon, workflow }); }
  finally { community.close?.(); economy.close?.(); pokemon.close?.(); }
}
const owner = { userId: "owner", displayName: "Owner", isModerator: true, isBroadcaster: true };

test("raid message: anyone posts, only broadcaster sets, tenant-scoped and preserved by other settings saves", () => fixture(({ community, workflow }) => {
  assert.equal(canonicalDonorCommandTrigger("!raid"), "!raidmessage");
  assert.match(workflow.execute(invocation("!raidmessage")), /No raid message saved yet/);
  assert.match(workflow.execute(invocation("!raidmessage", ["raid", "us!"])), /Only the broadcaster/);
  assert.match(workflow.execute(invocation("!raidmessage", ["x".repeat(451)], owner)), /too long/);
  assert.match(workflow.execute(invocation("!raidmessage", ["We", "are", "raiding", "you!"], owner)), /Raid message saved/);
  assert.equal(workflow.execute(invocation("!raidmessage")), "We are raiding you!");
  community.saveSettings("tenant-a", { welcomeEnabled: true });
  assert.equal(workflow.execute(invocation("!raidmessage")), "We are raiding you!", "unrelated settings save must not drop the raid message");
  assert.match(workflow.execute({ ...invocation("!raidmessage"), tenantId: "tenant-b" }), /No raid message saved yet/);
}));

test("raid message reaches a non-moderator through the donor command services moderation family", async () => {
  await fixture(async ({ workflow }) => {
    workflow.execute(invocation("!raidmessage", ["Hello", "raiders"], owner));
    const services = new DefaultStreamWeaverDonorCommandServices({ moderation: { execute: (i) => workflow.execute(i) } });
    const result = await services.execute(invocation("!raidmessage"));
    assert.deepEqual(result, { handled: true, text: "Hello raiders" });
    const modOnly = await services.execute(invocation("!settitle", ["New"]));
    assert.match(modOnly.text, /only mods/);
  });
});

test("bitsleader and cleader rank real store data and support donor @mention comparison", () => fixture(({ economy, pokemon, workflow }) => {
  economy.adjustOnce("tenant-a", "viewer-1", "add", 50, "op-1", "owner");
  economy.adjustOnce("tenant-a", "rival-1", "add", 80, "op-2", "owner");
  assert.match(workflow.execute(invocation("!bitsleader")), /#1 rival-1 80 \| #2 viewer-1 50/);
  assert.match(workflow.execute(invocation("!bitsleader", ["@rival-1"])), /Viewer \(#2 - 50\) vs @rival-1 \(#1 - 80\) → They're ahead!/);

  const cards = Array.from({ length: 9 }, (_, i) => ({ name: `Card${i}`, number: String(i + 1), setCode: "base", rarity: i < 4 ? "Common" : i < 7 ? "Uncommon" : i === 7 ? "Rare" : "Energy", supertype: i === 8 ? "Energy" : "Pokémon" }));
  const ownerActor = { id: "owner", displayName: "Owner", owner: true };
  pokemon.act("tenant-a", ownerActor, { action: "catalog", requestId: "cat-1", set: "base", catalog: { name: "Base", cards } });
  pokemon.act("tenant-a", ownerActor, { action: "grant", requestId: "grant-1", userId: "viewer-1", set: "base", count: 1 });
  pokemon.act("tenant-a", { id: "viewer-1", displayName: "Viewer", owner: false }, { action: "open", requestId: "open-1", set: "base" });
  assert.match(workflow.execute(invocation("!cleader")), /#1 Viewer 9/);
  assert.match(workflow.execute(invocation("!cleader", ["@Owner"])), /Viewer \(#1 - 9\) vs @Owner \(#2 - 0\) → You're ahead!/);
}));

test("!show finds owned cards by name fragment and set-number, with donor usage and miss replies", () => fixture(({ pokemon, workflow }) => {
  assert.match(workflow.execute(invocation("!show")), /usage: !show <card name>/);
  assert.match(workflow.execute(invocation("!show", ["Pikachu"])), /you don't own any card matching "Pikachu"/);
  const cards = Array.from({ length: 9 }, (_, i) => ({ name: i === 0 ? "Pikachu" : `Card${i}`, number: String(i + 1), setCode: "base", rarity: i < 4 ? "Common" : i < 7 ? "Uncommon" : i === 7 ? "Rare" : "Energy", supertype: i === 8 ? "Energy" : "Pokémon" }));
  const ownerActor = { id: "owner", displayName: "Owner", owner: true };
  pokemon.act("tenant-a", ownerActor, { action: "catalog", requestId: "cat-1", set: "base", catalog: { name: "Base", cards } });
  pokemon.act("tenant-a", ownerActor, { action: "grant", requestId: "grant-1", userId: "viewer-1", set: "base", count: 3 });
  for (let i = 0; i < 3; i++) pokemon.act("tenant-a", { id: "viewer-1", displayName: "Viewer", owner: false }, { action: "open", requestId: `open-${i}`, set: "base" });
  const owned = pokemon.snapshot("tenant-a", { id: "viewer-1", displayName: "Viewer", owner: false }).trainer.collection.cards;
  assert.ok(owned.length >= 9);
  const first = owned[0];
  assert.match(workflow.execute(invocation("!show", [`${first.setCode}-${first.number}`])), new RegExp(first.name));
  assert.match(workflow.execute(invocation("!show", [first.name.slice(0, 4).toLowerCase()])), /Pokédex/);
  assert.equal(workflow.execute(invocation("!boop")), undefined, "unrelated triggers stay with their existing handlers");
}));

test("!brb/!back: mod or broadcaster queues BRB task, viewer refused", () => fixture(({ community, workflow }) => {
  assert.match(workflow.execute(invocation("!brb")), /Only a moderator/);
  assert.match(workflow.execute(invocation("!brb", [], { isModerator: true })), /BRB clips/);
  assert.equal(workflow.execute(invocation("!back", [], owner)), "👋 Welcome back!");
  const tasks = community.pendingTasks().filter((t) => t.tenant === "tenant-a");
  assert.deepEqual(tasks.map((t) => t.body.action).sort(), ["brb-start", "brb-stop"]);
}));

test("bare !accept delegates to pokemon accept with guidance instead of silence", () => fixture(({ workflow }) => {
  assert.match(workflow.execute(invocation("!accept")), /Viewer, (Choose your active trade ID|link)/i);
}));
