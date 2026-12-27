import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ensureStreamWeaverPermanentSeed,
  MT_PERMANENT_ATHENA_TRIGGER_PATTERN,
  MT_PERMANENT_PERSONA,
  MT_PERMANENT_SEED_TENANT_ID,
  MT_PERMANENT_TEST_MARKER,
  MT_PERMANENT_TEST_PACKAGE_ID,
  MT_PERMANENT_TEST_TRIGGER,
  SqliteStreamWeaverCommandState,
  SqliteStreamWeaverSummonStore,
  StreamWeaverChatGatewayConsumer,
  planStreamWeaverPersonaRoute,
  StreamWeaverFlowPackageStore,
  StreamWeaverInstalledFlowConsumer,
  StreamWeaverPersonaSettingsStore,
} from "../apps/streamweaver/dist/index.js";

function delivery({ tenantId, channelId, text, id, username = "mtman1987" }) {
  return {
    schemaVersion: 1, deliveryId: id, consumerId: "test", attempts: 0,
    message: {
      schemaVersion: 1, tenantId, provider: "twitch", connectionId: "twitch-bot-test", channelId,
      messageId: id, text, occurredAt: "2026-12-27T17:30:00.000Z",
      actor: { providerUserId: "94371378", canonicalUserId: "usr_owner_mtman1987", username, displayName: "MT", isBot: false, roles: ["broadcaster"] },
      mentions: [],
    },
  };
}

test("permanent seed restores MT's Athena persona and !hello command after a total database wipe", async () => {
  const directory = mkdtempSync(join(tmpdir(), "spmt-mt-permanent-seed-"));
  const path = join(directory, "streamweaver.sqlite");
  try {
    // First boot on an empty database: both pieces are seeded.
    let personas = new StreamWeaverPersonaSettingsStore(path);
    let flows = new StreamWeaverFlowPackageStore(path);
    const first = ensureStreamWeaverPermanentSeed(personas, flows);
    assert.equal(first.persona, "imported");
    assert.equal(first.flow, "installed");
    assert.deepEqual(personas.get(MT_PERMANENT_SEED_TENANT_ID), MT_PERMANENT_PERSONA);
    // The persona is scoped to MT's tenant only.
    assert.equal(personas.get("someone-else"), undefined);
    assert.equal(flows.listInstalledPackages("someone-else").some((item) => item.packageId === MT_PERMANENT_TEST_PACKAGE_ID), false);
    personas.close(); flows.close();

    // MT edits his persona: the seed must never overwrite his save.
    personas = new StreamWeaverPersonaSettingsStore(path);
    flows = new StreamWeaverFlowPackageStore(path);
    const current = personas.read(MT_PERMANENT_SEED_TENANT_ID);
    personas.patch(MT_PERMANENT_SEED_TENANT_ID, { schemaVersion: 1, expectedRevision: current.revision, values: { instructions: "MT's own edited instructions." } });
    const second = ensureStreamWeaverPermanentSeed(personas, flows);
    assert.equal(second.persona, "already-configured");
    assert.equal(second.flow, "already-installed");
    assert.equal(personas.get(MT_PERMANENT_SEED_TENANT_ID).instructions, "MT's own edited instructions.");
    personas.close(); flows.close();

    // Total wipe: a brand-new database file gets both pieces back.
    const wipedPath = join(directory, "wiped.sqlite");
    personas = new StreamWeaverPersonaSettingsStore(wipedPath);
    flows = new StreamWeaverFlowPackageStore(wipedPath);
    const third = ensureStreamWeaverPermanentSeed(personas, flows);
    assert.equal(third.persona, "imported");
    assert.equal(third.flow, "installed");

    // Simulated chat, command path: "!hello" fires the seeded flow and
    // the bot sends the permanent-test reply through egress.
    const sent = [];
    const egress = { send: async (message) => { sent.push(message); return { providerMessageId: `sim-${sent.length}` }; } };
    const state = new SqliteStreamWeaverCommandState(wipedPath);
    const installedFlows = new StreamWeaverInstalledFlowConsumer(flows, state, egress);
    const hello = delivery({ tenantId: MT_PERMANENT_SEED_TENANT_ID, channelId: "spacemountainlive", text: MT_PERMANENT_TEST_TRIGGER, id: "sim-hello-1" });
    assert.equal(installedFlows.accepts(hello.message), true);
    await installedFlows.deliver(hello);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, new RegExp(MT_PERMANENT_TEST_MARKER));
    assert.match(sent[0].text, /MT/);

    // Simulated chat, persona path: "athena hello" in a home channel,
    // with no !command, routes to an Athena invocation carrying the
    // message text — the AI reply itself is produced by Stellar Core's
    // free provider chain in production and stubbed here.
    const summons = new SqliteStreamWeaverSummonStore(wipedPath);
    const invocations = [];
    const runtime = { invoke: async (invocation) => { invocations.push(invocation); return { status: "reply", text: "Hello MT — Athena heard you. [simulated AI reply]" }; } };
    const personaConsumer = new StreamWeaverChatGatewayConsumer(summons, personas, runtime, egress);
    const chat = delivery({ tenantId: MT_PERMANENT_SEED_TENANT_ID, channelId: "mtman1987", text: "athena hello", id: "sim-athena-1" });
    assert.equal(personaConsumer.accepts(chat.message), true);
    await personaConsumer.deliver(chat);
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].presentation.displayName, "Athena");
    assert.match(invocations[0].message, /hello/i);
    assert.equal(sent.length, 2);
    assert.match(sent[1].text, /Athena heard you/);

    // MT's donor pattern, quoted verbatim: "(?i).*@?athena.*". The
    // home-channel matcher must be exactly that shape — any case,
    // optional @, name anywhere, and NO word boundaries.
    assert.equal(MT_PERMANENT_ATHENA_TRIGGER_PATTERN, "(?i).*@?athena.*");
    const seededConfig = personas.get(MT_PERMANENT_SEED_TENANT_ID);
    for (const [id, text] of [
      ["sim-pattern-1", "well @ATHENA that was natural chat"],
      ["sim-pattern-2", "the name appears inside bathena without boundaries"],
      ["sim-pattern-3", "athena2 still contains the trigger name"],
    ]) {
      const routed = planStreamWeaverPersonaRoute(delivery({ tenantId: MT_PERMANENT_SEED_TENANT_ID, channelId: "spacemountainlive", text, id }), seededConfig);
      assert.equal(routed.kind, "invoke", text);
    }

    // A message that never names Athena stays silent.
    const quiet = delivery({ tenantId: MT_PERMANENT_SEED_TENANT_ID, channelId: "mtman1987", text: "great stream tonight everyone", id: "sim-quiet-1" });
    await personaConsumer.deliver(quiet);
    assert.equal(invocations.length, 1);
    assert.equal(sent.length, 2);

    state.close(); summons.close(); personas.close(); flows.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
