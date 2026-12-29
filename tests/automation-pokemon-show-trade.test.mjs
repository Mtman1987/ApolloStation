import assert from "node:assert/strict";
import test from "node:test";
import { SubActionExecutor } from "../apps/streamweaver/dist/automation/SubActionExecutor.js";
import { bindAutomationHostServices } from "../apps/streamweaver/dist/automation/automation-host.js";

// Registry ids 8004-8005 (Show Pokemon Card / Initiate Pokemon
// Trade) were advertised in SubActionRegistry with required
// cardIdentifier / targetUser fields, but had no SubActionType, no
// handler, and no executor route, so automations using them did
// nothing. Both host roads already existed (the collection read
// and initiatePokemonTrade); this wires the executor to them.
const cards = [
  { id: "base-4", name: "Charizard", number: "4", setCode: "base", rarity: "Rare Holo", imageUrl: "https://example.invalid/charizard.png" },
  { name: "Pikachu", number: "58", setCode: "base", rarity: "Common" },
];
const trades = [];
bindAutomationHostServices({
  pokemon: {
    act: (tenantId, actor, request) => {
      if (request.action === "collection") {
        return { collection: { cards, packsOpened: 2 } };
      }
      if (request.action === "trade") {
        trades.push({ tenantId, actor, request });
        return {};
      }
      throw new Error(`unexpected action ${request.action}`);
    },
  },
});

test("show pokemon card finds by name, id, and set-number", async () => {
  const executor = new SubActionExecutor();

  const byName = { tenantId: "tenant-pokemon-c", userName: "Ash", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction(
      { id: "show", type: 8004, enabled: true, cardIdentifier: "charizard" },
      byName,
    ),
    true,
  );
  assert.equal(byName.variables.pokemonCardName, "Charizard");
  assert.equal(byName.variables.pokemonCardId, "base-4");
  assert.equal(byName.variables.pokemonCardRarity, "Rare Holo");

  // %rawInput% resolves from the triggering message.
  const byRaw = { tenantId: "tenant-pokemon-c", userName: "Ash", rawInput: "base-58", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction(
      { id: "show", type: 8004, enabled: true, cardIdentifier: "%rawInput%" },
      byRaw,
    ),
    true,
  );
  assert.equal(byRaw.variables.pokemonCardName, "Pikachu");
  assert.equal(byRaw.variables.pokemonCardId, "base-58");
});

test("show/trade fail plainly and trade reaches the store", async () => {
  const executor = new SubActionExecutor();

  // No matching card: plain failure, no invented card.
  const missing = { tenantId: "tenant-pokemon-d", userName: "Ash", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction(
      { id: "show", type: 8004, enabled: true, cardIdentifier: "Mewtwo" },
      missing,
    ),
    false,
  );
  assert.equal(missing.variables.pokemonCard, undefined);

  // Missing identifier and self-trade fail without touching the store.
  const noId = { tenantId: "tenant-pokemon-d", userName: "Ash", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction({ id: "show", type: 8004, enabled: true }, noId),
    false,
  );
  const self = { tenantId: "tenant-pokemon-d", userName: "Ash", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction(
      { id: "trade", type: 8005, enabled: true, targetUser: "@ash" },
      self,
    ),
    false,
  );
  assert.equal(trades.length, 0);

  const ctx = { tenantId: "tenant-pokemon-d", userName: "Ash", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction(
      { id: "trade", type: 8005, enabled: true, targetUser: "@Misty" },
      ctx,
    ),
    true,
  );
  assert.equal(ctx.variables.pokemonTradeTarget, "Misty");
  assert.equal(trades.length, 1);
  assert.equal(trades[0].request.action, "trade");
});
