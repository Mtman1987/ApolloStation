import assert from "node:assert/strict";
import test from "node:test";
import { SubActionExecutor } from "../apps/streamweaver/dist/automation/SubActionExecutor.js";
import { bindAutomationHostServices } from "../apps/streamweaver/dist/automation/automation-host.js";

// Registry ids 8001-8003 (Pokemon pack open / collection show /
// cards list) were advertised in SubActionRegistry, but the
// executor only routed the legacy string types, so an automation
// using the numeric registry ids did nothing; 8003 had no handler
// at all. The list reads the same real collection road as the
// collection view, one page at a time.
const cards = Array.from({ length: 25 }, (_, i) => ({ name: `Card${i + 1}` }));
bindAutomationHostServices({
  pokemon: {
    act: (tenantId, actor, request) => {
      assert.equal(request.action, "collection");
      return { collection: { cards, packsOpened: 3 } };
    },
  },
});

test("pokemon cards list returns one page with true totals", async () => {
  const executor = new SubActionExecutor();
  const ctx = { tenantId: "tenant-pokemon-a", userName: "Ash", variables: {}, args: {} };

  assert.equal(
    await executor.executeSubAction({ id: "list", type: 8003, enabled: true }, ctx),
    true,
  );
  assert.equal(ctx.variables.pokemonCards.length, 10);
  assert.equal(ctx.variables.pokemonCards[0].name, "Card1");
  assert.equal(ctx.variables.pokemonCardNames.startsWith("Card1, Card2"), true);
  assert.equal(ctx.variables.pokemonCardCount, 25);
  assert.equal(ctx.variables.pokemonPackCount, 3);
  assert.equal(ctx.variables.pokemonPage, 1);
  assert.equal(ctx.variables.pokemonPageCount, 3);

  const page3 = { tenantId: "tenant-pokemon-a", userName: "Ash", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction(
      { id: "list", type: 8003, enabled: true, page: 3, pageSize: 10 },
      page3,
    ),
    true,
  );
  assert.deepEqual(
    page3.variables.pokemonCards.map((card) => card.name),
    ["Card21", "Card22", "Card23", "Card24", "Card25"],
  );

  // A page past the end is an empty list with the true totals.
  const past = { tenantId: "tenant-pokemon-a", userName: "Ash", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction(
      { id: "list", type: 8003, enabled: true, page: 99 },
      past,
    ),
    true,
  );
  assert.deepEqual(past.variables.pokemonCards, []);
  assert.equal(past.variables.pokemonCardCount, 25);
});

test("pokemon numeric ids route and missing username fails plainly", async () => {
  const executor = new SubActionExecutor();

  // 8002 now reaches the existing collection handler.
  const ctx = { tenantId: "tenant-pokemon-b", userName: "Ash", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction({ id: "show", type: 8002, enabled: true }, ctx),
    true,
  );
  assert.equal(ctx.variables.pokemonCardCount, 25);
  assert.equal(ctx.variables.pokemonPackCount, 3);

  // No username in context: plain failure, no invented cards.
  const anon = { tenantId: "tenant-pokemon-b", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction({ id: "list", type: 8003, enabled: true }, anon),
    false,
  );
  assert.equal(anon.variables.pokemonCards, undefined);
});
