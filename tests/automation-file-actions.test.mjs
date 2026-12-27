import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { StreamWeaverAutomationStore } from "../apps/streamweaver/dist/automation/automation-store.js";
import {
  bindAutomationVariablesStore,
  normalizeAutomationFilePath,
  setGlobalVariable,
} from "../apps/streamweaver/dist/automation/automation-variables-store.js";
import { FileHandlers } from "../apps/streamweaver/dist/automation/subactions/SubActionHandlers.js";

const TENANT = "tenant-files";

async function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), "automation-files-"));
  const store = new StreamWeaverAutomationStore(join(dir, "test.db"));
  bindAutomationVariablesStore(store);
  try {
    await fn(store);
  } finally {
    bindAutomationVariablesStore(undefined);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("write, append, and read round-trip in the tenant's virtual files", async () => {
  await withStore(async () => {
    const ctx = { tenantId: TENANT, variables: { user: "mt" } };
    let r = await FileHandlers.handleWriteToFile(
      { file: "C:\\logs\\deaths.txt", text: "death by %user%", append: false }, ctx);
    assert.equal(r.success, true);
    r = await FileHandlers.handleWriteToFile(
      { file: "logs/deaths.txt", text: "again", append: true }, ctx);
    assert.equal(r.success, true);
    r = await FileHandlers.handleReadFromFile(
      { file: "logs\\deaths.txt", variableName: "content" }, ctx);
    assert.equal(r.success, true);
    assert.equal(r.variables.content, "death by mt\nagain");
    // Overwrite replaces, and global variables survive file writes.
    await setGlobalVariable("keep", 1, TENANT);
    await FileHandlers.handleWriteToFile(
      { file: "logs/deaths.txt", text: "fresh", append: false }, ctx);
    r = await FileHandlers.handleReadFromFile({ file: "logs/deaths.txt" }, ctx);
    assert.equal(r.variables.fileContent, "fresh");
  });
});

test("missing file and empty path fail plainly; tenants are isolated", async () => {
  await withStore(async () => {
    const ctx = { tenantId: TENANT };
    let r = await FileHandlers.handleReadFromFile({ file: "nope.txt" }, ctx);
    assert.equal(r.success, false);
    assert.match(r.error, /not found/);
    r = await FileHandlers.handleWriteToFile({ file: "  ", text: "x" }, ctx);
    assert.equal(r.success, false);
    await FileHandlers.handleWriteToFile({ file: "a.txt", text: "mine" }, ctx);
    r = await FileHandlers.handleReadFromFile({ file: "a.txt" }, { tenantId: "other" });
    assert.equal(r.success, false);
  });
});

test("donor paths normalize to safe relative keys", () => {
  assert.equal(normalizeAutomationFilePath("C:\\logs\\..\\deaths.txt"), "logs/deaths.txt");
  assert.equal(normalizeAutomationFilePath("../../etc/passwd"), "etc/passwd");
  assert.equal(normalizeAutomationFilePath("  "), "");
});
