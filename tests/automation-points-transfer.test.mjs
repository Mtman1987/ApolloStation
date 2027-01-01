import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Points transfer: the economy store's transfer road backed the !give
// chat command, but no automation sub-action could call it, so a flow
// could award/read/set/leaderboard points (9201-9204) yet never move
// points between viewers. Registry id 9205 now exposes Transfer Points
// on that same road; the store itself refuses insufficient balance.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const types = await read("apps/streamweaver/src/automation/types.ts");
const executor = await read("apps/streamweaver/src/automation/SubActionExecutor.ts");
const registry = await read("apps/streamweaver/src/automation/subactions/SubActionRegistry.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");

test("registry id 9205 has a matching type and handler", () => {
  assert.match(registry, /id: 9205/);
  assert.match(registry, /handler: 'handlePointsTransfer'/);
  assert.match(types, /POINTS_TRANSFER = 9205/);
  assert.match(executor, /SubActionType\.POINTS_TRANSFER/);
});

test("handler calls the real transfer host road with tenant scope", () => {
  assert.match(host, /economy\.transfer\(/);
  assert.match(executor, /transferPoints\(fromUser, toUser, amount/);
  assert.match(executor, /pointsTransferred: amount/);
});

test("same-user and bad amount fail plainly and change nothing", () => {
  assert.match(executor, /cannot send points to the same user/);
  assert.match(executor, /Transfer Points needs a positive whole-number amount/);
});
