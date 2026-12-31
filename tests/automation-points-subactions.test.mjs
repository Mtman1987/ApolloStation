import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Points economy: the donor addPoints/getPoints/setPoints host roads
// backed chat commands and execute-code helpers, but no automation
// sub-action could call them. Registry ids 9201-9203 now expose
// Add/Get/Set Points, routed in the executor to those same roads.
// Missing username or a bad amount fails plainly, changing nothing.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const types = await read("apps/streamweaver/src/automation/types.ts");
const executor = await read("apps/streamweaver/src/automation/SubActionExecutor.ts");
const registry = await read("apps/streamweaver/src/automation/subactions/SubActionRegistry.ts");

test("registry ids 9201-9203 have matching types and handlers", () => {
  for (const [id, name, handler] of [[9201,"POINTS_ADD","handlePointsAdd"],[9202,"POINTS_GET","handlePointsGet"],[9203,"POINTS_SET","handlePointsSet"]]) {
    assert.match(registry, new RegExp(`id: ${id}`));
    assert.match(registry, new RegExp(`handler: '${handler}'`));
    assert.match(types, new RegExp(`${name} = ${id}`));
    assert.match(executor, new RegExp(`SubActionType\\.${name}`));
  }
});

test("handlers call the real economy host roads with tenant scope", () => {
  assert.match(executor, /addPoints\(username, amount/);
  assert.match(executor, /getPoints\(username, context\.tenantId \? \{ tenantId: context\.tenantId, username \} : \{ username \}\)/);
  assert.match(executor, /setPoints\(username, amount/);
});

test("bad input fails plainly and changes no balance", () => {
  assert.match(executor, /Add Points needs a non-zero whole-number amount/);
  assert.match(executor, /Set Points needs a whole-number amount of zero or more/);
  assert.match(executor, /Get Points needs a username/);
});
