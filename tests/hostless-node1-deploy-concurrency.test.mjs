import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const release = await readFile(new URL("../.github/workflows/hostless-three-node-deploy.yml", import.meta.url), "utf8");
const recovery = await readFile(new URL("../.github/workflows/apollo-recovery-node1.yml", import.meta.url), "utf8");

test("Node 1 recovery workflow edits enter the fully gated production release path", () => {
  const push = release.split("  push:")[1]?.split("  workflow_dispatch:")[0] || "";
  assert.match(push, /- \".github\/workflows\/apollo-recovery-node1\.yml\"/);
  assert.match(release, /tools\/apollo-bulletin\/\*\|\.github\/workflows\/apollo-recovery-node1\.yml\|\.github\/workflows\/hostless-three-node-deploy\.yml\)\s+NODE1=true\s+;;/);
  assert.doesNotMatch(recovery, /^  push:/m);
});

test("manual recovery deployment shares the normal Node 1 concurrency lock", () => {
  assert.match(release, /group: apollo-hostless-\$\{\{ matrix\.node \}\}/);
  assert.match(recovery, /group: apollo-hostless-node1/);
  assert.match(recovery, /cancel-in-progress: false/);
});
