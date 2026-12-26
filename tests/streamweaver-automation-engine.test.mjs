import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { StreamWeaverProviderRuntime } from "../apps/streamweaver/dist/index.js";
import { AutomationEngine } from "../apps/streamweaver/dist/automation/AutomationEngine.js";
import { StreamWeaverAutomationStore } from "../apps/streamweaver/dist/automation/automation-store.js";
import { listGlobalVariables } from "../apps/streamweaver/dist/automation/automation-variables-store.js";
import { SubActionType, TriggerType } from "../apps/streamweaver/dist/automation/types.js";
import { SqliteStreamWeaverEconomyStore } from "../apps/streamweaver/dist/economy.js";

const TENANT = "tenant-automation";

function seedAutomationConfiguration(databasePath) {
  const engine = new AutomationEngine();
  const command = engine.getCommandManager().createCommand({
    name: "Hello",
    command: "!hello",
  });
  engine.getActionManager().createAction({
    name: "Hello action",
    triggers: [
      { id: "trigger-hello", type: TriggerType.COMMAND, enabled: true, commandId: command.id },
    ],
    subActions: [
      { id: "sub-send", type: SubActionType.SEND_MESSAGE, enabled: true, index: 0, message: "Hello %userName%!" },
      { id: "sub-var", type: SubActionType.SET_GLOBAL_VAR, enabled: true, index: 1, variableName: "lastGreeter", value: "%userName%" },
      { id: "sub-points", type: SubActionType.EXECUTE_CODE, enabled: true, index: 2, code: "await points.add(25);" },
    ],
  });
  const store = new StreamWeaverAutomationStore(databasePath);
  try {
    store.setConfiguration(TENANT, engine.exportConfiguration());
  } finally {
    store.close();
  }
}

function chatMessage(text, overrides = {}) {
  return {
    schemaVersion: 1,
    tenantId: TENANT,
    provider: "twitch",
    connectionId: "twitch-main",
    channelId: "chan-1",
    messageId: "msg-1",
    text,
    occurredAt: new Date().toISOString(),
    actor: {
      providerUserId: "tw-viewer-1",
      canonicalUserId: "user-1",
      username: "viewer1",
      displayName: "Viewer One",
      isBot: false,
      roles: ["member"],
    },
    mentions: [],
    ...overrides,
  };
}

function openRuntime(databasePath, sent, extraOptions = {}) {
  const client = {
    async invokeCommunityAssistant() { throw new Error("assistant was not expected"); },
    async getExecutionJob() { throw new Error("jobs were not expected"); },
    async createExecutionJob() { throw new Error("jobs were not expected"); },
    async publishEvent() {},
    async awardXp() { throw new Error("SPMT exchange was not expected"); },
    async request() { throw new Error("canonical provider lookup was not expected"); },
  };
  return new StreamWeaverProviderRuntime({
    databasePath,
    client,
    egress: {
      send: async (message) => { sent.push(structuredClone(message)); },
    },
    connections: [
      { tenantId: TENANT, provider: "twitch", connectionId: "twitch-main", channelId: "chan-1", desired: true },
    ],
    ...extraOptions,
  });
}

test("donor automation engine runs a seeded command end to end: chat reply, persisted variable, economy points", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-streamweaver-automation-"));
  const databasePath = join(dir, "streamweaver.sqlite");
  seedAutomationConfiguration(databasePath);
  const sent = [];
  const runtime = openRuntime(databasePath, sent, { allowProviderWrites: true });
  try {
    // The engine is an observer, never a consumer: the supervised consumer
    // list the chat gateway asserts on must stay exactly as it was.
    assert.equal(runtime.consumerIds().includes("streamweaver.automation"), false);
    assert.equal(
      runtime.messageObservers.some((observer) => observer.id === "streamweaver.automation"),
      true,
    );
    const stats = runtime.automation.stats();
    assert.equal(stats.tenants, 1);
    assert.equal(stats.commands, 1);
    assert.equal(stats.actions, 1);
    assert.equal(stats.triggers, 1);
    assert.equal(stats.triggerTypes, 10, "donor trigger registry is populated");
    assert.ok(stats.subActionTypes >= 40, "donor sub-action registry is populated");

    await runtime.automation.handleMessage(chatMessage("!hello"));

    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, "Hello viewer1!");
    assert.equal(sent[0].tenantId, TENANT);
    assert.equal(sent[0].provider, "twitch");
    assert.equal(sent[0].connectionId, "twitch-main");
    assert.equal(sent[0].channelId, "chan-1");

    const variables = await listGlobalVariables(TENANT);
    assert.equal(variables.lastGreeter, "viewer1");

    const economy = new SqliteStreamWeaverEconomyStore(databasePath);
    try {
      assert.equal(economy.getWallet(TENANT, "user-1").balance, 25);
    } finally {
      economy.close();
    }

    // A message that matches no command changes nothing.
    await runtime.automation.handleMessage(chatMessage("just chatting", { messageId: "msg-2" }));
    assert.equal(sent.length, 1);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("automation stays inert when provider writes are not allowed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-streamweaver-automation-gated-"));
  const databasePath = join(dir, "streamweaver.sqlite");
  seedAutomationConfiguration(databasePath);
  const sent = [];
  const runtime = openRuntime(databasePath, sent, { allowProviderWrites: false });
  try {
    runtime.automation.observe(chatMessage("!hello"));
    await runtime.automation.handleMessage(chatMessage("!hello"));
    assert.equal(sent.length, 0);
    const economy = new SqliteStreamWeaverEconomyStore(databasePath);
    try {
      assert.equal(economy.getWallet(TENANT, "user-1").balance, 0);
    } finally {
      economy.close();
    }
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
