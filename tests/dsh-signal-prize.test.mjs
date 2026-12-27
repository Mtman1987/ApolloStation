import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DSH_SIGNAL_BADGE_URL,
  DSH_SIGNAL_EGG_EVENT_TYPE,
  handleDshSignalPrize,
  isDshSignalCompletionEvent,
  parseDshSignalPrizeText,
} from "../apps/discord-stream-hub/dist/signal-prize.js";

const worker = readFileSync(new URL("../apps/discord-stream-hub/src/live-worker.ts", import.meta.url), "utf8");

test("the prize command split matches the donor's !signal handling", () => {
  assert.equal(parseDshSignalPrizeText("!signal"), undefined);
  assert.equal(parseDshSignalPrizeText("!signal   "), undefined);
  assert.equal(parseDshSignalPrizeText("!signal hello world"), "hello world");
  assert.equal(parseDshSignalPrizeText("!SIGNAL up here"), "up here");
  assert.equal(parseDshSignalPrizeText("say !signal hi"), undefined);
  assert.equal(parseDshSignalPrizeText("!signalx hi"), undefined);
  assert.equal(parseDshSignalPrizeText("!signal  spaced  out "), "spaced  out");
});

test("entitlement reads only the account's own signal completion events", () => {
  const mine = { type: DSH_SIGNAL_EGG_EVENT_TYPE, payload: { schemaVersion: 1, userId: "user-1", egg: "signal", completed: true, wins: 1 } };
  assert.equal(isDshSignalCompletionEvent(mine, "user-1"), true);
  assert.equal(isDshSignalCompletionEvent(mine, "user-2"), false);
  assert.equal(isDshSignalCompletionEvent({ type: DSH_SIGNAL_EGG_EVENT_TYPE, payload: { userId: "user-1", egg: "rocket", completed: true } }, "user-1"), false);
  assert.equal(isDshSignalCompletionEvent({ type: DSH_SIGNAL_EGG_EVENT_TYPE, payload: { userId: "user-1", egg: "signal", completed: false } }, "user-1"), false);
});

function fakePorts({ entitled = false, resolvedUserId = "user-9" } = {}) {
  const calls = { created: [], deleted: [], resolved: [], listed: [] };
  const ports = {
    listSignalCompletions: async (tenantId, userId) => {
      calls.listed.push([tenantId, userId]);
      return entitled
        ? [{ type: DSH_SIGNAL_EGG_EVENT_TYPE, payload: { schemaVersion: 1, userId, egg: "signal", completed: true, wins: 2 } }]
        : [];
    },
    resolveUserId: async (tenantId, providerUserId) => {
      calls.resolved.push([tenantId, providerUserId]);
      return resolvedUserId;
    },
    createMessage: async (tenantId, channelId, payload) => {
      calls.created.push([tenantId, channelId, payload]);
      return "posted-1";
    },
    deleteMessage: async (tenantId, channelId, messageId) => {
      calls.deleted.push([tenantId, channelId, messageId]);
    },
  };
  return { ports, calls };
}

const baseInput = {
  tenantId: "tenant-a",
  channelId: "chan-1",
  messageId: "msg-1",
  providerUserId: "discord-1",
  username: "pilot",
  displayName: "Pilot",
  signalText: "meet at the old dock",
};

test("a winner's message is reposted highlighted and the raw command deleted", async () => {
  const { ports, calls } = fakePorts({ entitled: true });
  const result = await handleDshSignalPrize(ports, { ...baseInput, canonicalUserId: "user-1" });
  assert.equal(result.ok, true);
  assert.equal(result.messageId, "posted-1");
  assert.deepEqual(calls.listed, [["tenant-a", "user-1"]]);
  assert.equal(calls.created.length, 1);
  const [, , payload] = calls.created[0];
  assert.equal(payload.content, "");
  assert.equal(payload.embeds.length, 1);
  const embed = payload.embeds[0];
  assert.equal(embed.title, "📡 SIGNAL");
  assert.equal(embed.description, "**meet at the old dock**");
  assert.equal(embed.footer.text, "SIGNAL LOCKED • MESSAGE ACQUIRED");
  assert.equal(embed.thumbnail.url, DSH_SIGNAL_BADGE_URL);
  assert.equal(embed.author.name, "Pilot");
  assert.deepEqual(calls.deleted, [["tenant-a", "chan-1", "msg-1"]]);
});

test("identity is resolved from the provider id when the chat record has no canonical user", async () => {
  const { ports, calls } = fakePorts({ entitled: true, resolvedUserId: "user-9" });
  const result = await handleDshSignalPrize(ports, baseInput);
  assert.equal(result.ok, true);
  assert.deepEqual(calls.resolved, [["tenant-a", "discord-1"]]);
  assert.deepEqual(calls.listed, [["tenant-a", "user-9"]]);
});

test("without the egg, the donor's refusal is posted and nothing is deleted", async () => {
  const { ports, calls } = fakePorts({ entitled: false });
  const result = await handleDshSignalPrize(ports, { ...baseInput, canonicalUserId: "user-1" });
  assert.equal(result.ok, false);
  assert.equal(calls.created.length, 1);
  assert.equal(calls.created[0][2].content, "NO CARRIER AUTHORIZATION.");
  assert.equal(calls.deleted.length, 0);
});

test("the live worker runs the prize spend beside the bare !signal hunt trigger", () => {
  assert.match(worker, /from "\.\/signal-prize\.js"/);
  assert.match(worker, /parseDshSignalPrizeText\(record\.text\)/);
  assert.match(worker, /handleDshSignalPrize\(\{/);
  assert.match(worker, /type:DSH_SIGNAL_EGG_EVENT_TYPE,sourceAppId:userId/);
  assert.match(worker, /record\.text\.trim\(\)\.toLowerCase\(\)==="!signal"/);
});
