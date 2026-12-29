import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Create Array (7030) and Get Random Array Item (7031) were
// registry-advertised sub-actions with no SubActionType, no handler,
// and no executor route, so they fell into the legacy default,
// logged "Unknown sub-action type", and reported success while
// creating and picking nothing. They now run for real: create
// builds the array from comma-separated values (variables
// substituted first) under the named variable, and get-random
// picks one item from that array into the output variable.
// Missing names, values, or arrays fail plainly.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const types = await read("apps/streamweaver/src/automation/types.ts");
const handlers = await read("apps/streamweaver/src/automation/subactions/SubActionHandlers.ts");
const executor = await read("apps/streamweaver/src/automation/SubActionExecutor.ts");
const registry = await read("apps/streamweaver/src/automation/subactions/SubActionRegistry.ts");

test("registry ids 7030/7031 have matching sub-action types", () => {
  assert.match(registry, /id: 7030/);
  assert.match(registry, /handler: 'handleCreateArray'/);
  assert.match(registry, /id: 7031/);
  assert.match(registry, /handler: 'handleGetRandomArrayItem'/);
  assert.match(types, /CREATE_ARRAY = 7030/);
  assert.match(types, /GET_RANDOM_ARRAY_ITEM = 7031/);
});

test("executor routes both array sub-actions to the variable handlers", () => {
  assert.match(executor, /SubActionType\.CREATE_ARRAY/);
  assert.match(executor, /Variables\.handleCreateArray\(subAction, context\)/);
  assert.match(executor, /SubActionType\.GET_RANDOM_ARRAY_ITEM/);
  assert.match(executor, /Variables\.handleGetRandomArrayItem\(subAction, context\)/);
});

test("create array builds from comma-separated values and fails plainly when empty", () => {
  assert.match(handlers, /handleCreateArray/);
  assert.match(handlers, /split\(','\)/);
  assert.match(handlers, /\[arrayName\]: items/);
  assert.match(handlers, /Create Array: no array variable name given/);
  assert.match(handlers, /Create Array: no values given for/);
});

test("get random array item picks from the stored array and fails plainly when missing", () => {
  assert.match(handlers, /handleGetRandomArrayItem/);
  assert.match(handlers, /context\.variables\?\.\[arrayName\]/);
  assert.match(handlers, /Math\.floor\(Math\.random\(\) \* items\.length\)/);
  assert.match(handlers, /'randomItem'/);
  assert.match(handlers, /is missing or empty, so nothing was picked/);
});
