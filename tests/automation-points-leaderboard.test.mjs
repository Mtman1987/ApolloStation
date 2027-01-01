import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Points leaderboard: the donor getLeaderboard host road backed the
// !leaderboard chat command, but no automation sub-action could call
// it, so a flow could award/read/set points (9201-9203) yet never
// announce the standings without dropping into code. Registry id
// 9204 now exposes Get Points Leaderboard on that same road, with
// the chat command's shape: default 5 entries, at most 10.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const types = await read("apps/streamweaver/src/automation/types.ts");
const executor = await read("apps/streamweaver/src/automation/SubActionExecutor.ts");
const registry = await read("apps/streamweaver/src/automation/subactions/SubActionRegistry.ts");

test("registry id 9204 has a matching type and handler", () => {
  assert.match(registry, /id: 9204/);
  assert.match(registry, /handler: 'handlePointsLeaderboard'/);
  assert.match(types, /POINTS_LEADERBOARD = 9204/);
  assert.match(executor, /SubActionType\.POINTS_LEADERBOARD/);
});

test("handler calls the real leaderboard host road with tenant scope", () => {
  assert.match(executor, /getLeaderboard\(limit, context\.tenantId\)/);
  assert.match(executor, /leaderboardText/);
  assert.match(executor, /leaderboardCount: leaderboard\.length/);
});

test("bad limit fails plainly and reads nothing", () => {
  assert.match(executor, /Get Points Leaderboard needs a whole-number limit from 1 to 10/);
  assert.match(executor, /rawLimit === '' \? 5/);
});
