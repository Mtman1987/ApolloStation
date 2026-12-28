import assert from "node:assert/strict";
import test from "node:test";
import { planDshOrphanEmbedCleanup, dshScannerStartupStatus, cleanupDshTwitchWatcherEntries } from "../apps/discord-stream-hub/dist/index.js";
import { planVoiceTranslateTts, matchVoiceAiTrigger, planVoiceFullscreen } from "../apps/hearmeout/dist/index.js";
import { StreamWeaverCommunityStore, SqliteStreamWeaverEconomyStore, StreamWeaverDonorWorkflowCommands, StreamWeaverPokemonStore } from "../apps/streamweaver/dist/index.js";

const msg = (id, over = {}) => ({ id, channelId: "111111111111111111", authorId: "bot1", authorBot: true, embeds: [{ title: "x is now LIVE on Twitch" }], ...over });

test("DSH orphan cleanup: credential gate, keep tracked, bounded deletes", () => {
  const messages = [msg("1"), msg("2"), msg("3", { authorBot: false }), msg("4", { embeds: [{ title: "hello" }] })];
  assert.equal(planDshOrphanEmbedCleanup({ credentialConfigured: false, keepMessageIds: [], messages }).status, "skipped-no-credential");
  assert.equal(planDshOrphanEmbedCleanup({ credentialConfigured: true, startupServicesDisabled: true, keepMessageIds: [], messages }).status, "skipped-disabled");
  const plan = planDshOrphanEmbedCleanup({ credentialConfigured: true, botId: "bot1", keepMessageIds: ["2"], messages, maxDeletesPerRun: 1 });
  assert.deepEqual(plan.deleteIds, [{ channelId: "111111111111111111", messageId: "1" }]);
  assert.equal(plan.kept, 1);
});

test("DSH scanner startup status + Twitch watcher cleanup", () => {
  const status = dshScannerStartupStatus({ credentialConfigured: true, twitchWatcher: "running", orphanCleanup: "ready", queued: true });
  assert.equal(status.twitchWatcher, "running");
  assert.equal(status.credentialGate, "configured");
  const now = Date.parse("2026-12-26T00:00:00Z");
  const { kept, removed } = cleanupDshTwitchWatcherEntries([
    { twitchLogin: "LiveOne", isLive: true, lastSeenAt: "2026-12-20T00:00:00Z" },
    { twitchLogin: "liveone", isLive: true, lastSeenAt: "2026-12-26T00:00:00Z" },
    { twitchLogin: "stale", isLive: false, lastSeenAt: "2026-12-20T00:00:00Z" },
  ], now);
  assert.equal(kept.length, 1);
  assert.deepEqual(removed, ["liveone", "stale"]);
});

test("StreamWeaver bleader ranks badge/card data", () => {
  const community = new StreamWeaverCommunityStore(":memory:");
  const economy = new SqliteStreamWeaverEconomyStore(":memory:");
  const pokemon = new StreamWeaverPokemonStore(":memory:");
  try {
    const workflow = new StreamWeaverDonorWorkflowCommands(community, economy, pokemon);
    const inv = { tenantId: "tenant-a", deliveryId: "d1", command: { donorId: "bleader", trigger: "!bleader", family: "community", cooldownSeconds: 0 }, canonicalTrigger: "!bleader", args: [], rawText: "!bleader", actor: { userId: "viewer-1", providerUserId: "tw-1", username: "viewer", displayName: "Viewer", isModerator: false, isBroadcaster: false }, provider: "twitch", connectionId: "main", channelId: "chat" };
    assert.match(workflow.execute(inv), /Badges:|No badges/);
  } finally { community.close?.(); economy.close?.(); pokemon.close?.(); }
});

test("Voice translate TTS, AI trigger, fullscreen plans", () => {
  assert.equal(planVoiceTranslateTts({ text: "hola", sourceLanguage: "es", targetLanguage: "en", translatedText: "hello", ttsEnabled: true }).action, "speak-translated");
  assert.equal(planVoiceTranslateTts({ text: "hola", sourceLanguage: "es", targetLanguage: "en", ttsEnabled: true }).reason, "translation-pending");
  assert.equal(planVoiceTranslateTts({ text: "hi", sourceLanguage: "en", targetLanguage: "en", ttsEnabled: false }).reason, "tts-disabled");
  assert.deepEqual(matchVoiceAiTrigger("@Stella, play music", ["Stella"]), { triggered: true, wakeName: "Stella", prompt: "play music" });
  assert.equal(matchVoiceAiTrigger("hello Stella", ["Stella"]).triggered, false);
  assert.equal(planVoiceFullscreen({ isFullscreen: false, isExpanded: false, requestFullscreenSupported: true }).action, "expand-and-request");
  assert.equal(planVoiceFullscreen({ isFullscreen: true, isExpanded: true, requestFullscreenSupported: true }).action, "exit-fullscreen");
});
