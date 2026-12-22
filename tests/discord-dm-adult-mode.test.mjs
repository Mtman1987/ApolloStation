import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordDmAdultModeAssistant } from "../apps/chat-gateway/dist/discord-dm-adult-mode.js";

const dm = (text, overrides = {}) => ({
  schemaVersion: 1, tenantId: "tenant-a", provider: "discord", connectionId: "discord-main",
  channelId: "1416041303707353119", messageId: "1416041303707353120", text,
  occurredAt: "2026-11-23T00:00:00.000Z", providerUserId: "767875979561009173",
  username: "mtman1987", displayName: "MT", isBot: false, roles: ["member"], mentions: [],
  ...overrides,
});

async function fixture(identityRole = "owner", clientOverrides = {}, assistantOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), "apollo-discord-dm-"));
  const sent = [], invocations = [];
  const client = {
    async invokeCommunityAssistant(tenantId, input, key) {
      invocations.push({ tenantId, input, key });
      return { status: "accepted", jobId: "job-dm-1" };
    },
    async getExecutionJob() {
      return { billedUserId: "canonical-owner", state: "succeeded", result: { text: "Stellar answered the private message." } };
    },
    ...clientOverrides,
  };
  const assistant = new DiscordDmAdultModeAssistant({
    client, databasePath: join(directory, "chat.sqlite"),
    resolveIdentity: async () => ({ userId: "canonical-owner", tenantRole: identityRole }),
    sender: { provider: "discord", async send(message) { sent.push(message); return { providerMessageId: "sent-1" }; } },
    pollMs: 1,
    ...assistantOptions,
  });
  return { directory, assistant, sent, invocations, close: async () => { assistant.close(); await rm(directory,{recursive:true,force:true}); } };
}

test("owner DM Adult Mode command persists the setting and replies without invoking a model", async () => {
  const f = await fixture();
  try {
    await f.assistant.handle(dm("adult mode on"));
    assert.equal(f.invocations.length,0);
    assert.equal(f.sent.length,1);
    assert.equal(f.sent[0].channelId,"1416041303707353119");
    assert.equal(f.sent[0].replyToMessageId,"1416041303707353120");
    assert.match(f.sent[0].text,/Adult Mode is now ON/);
    await f.assistant.handle(dm("adult mode status",{messageId:"1416041303707353121"}));
    assert.match(f.sent[1].text,/Adult Mode is ON/);
  } finally { await f.close(); }
});

test("owner DM uses Apollo Stellar invocation and sends its completed result into the DM", async () => {
  const f = await fixture();
  try {
    await f.assistant.handle(dm("Can you help me?"));
    assert.equal(f.invocations.length,1);
    assert.equal(f.invocations[0].input.userId,"canonical-owner");
    assert.equal(f.invocations[0].input.surface,"app");
    assert.equal(f.invocations[0].input.conversationId,"discord-private:canonical-owner");
    assert.equal(f.invocations[0].input.presentation.memoryPolicy,"conversation");
    assert.match(f.invocations[0].input.presentation.instructions,/Adult Mode is disabled/);
    assert.equal(f.sent.length,1);
    assert.equal(f.sent[0].text,"Stellar answered the private message.");
  } finally { await f.close(); }
});

test("non-owner DMs are ignored and never enter the assistant", async () => {
  const f = await fixture("member");
  try {
    await f.assistant.handle(dm("private message"));
    assert.equal(f.invocations.length,0);
    assert.equal(f.sent.length,0);
  } finally { await f.close(); }
});

test("replayed Discord DM toggle cannot flip Adult Mode twice", async () => {
  const f = await fixture();
  try {
    const original = dm("adult mode toggle");
    await f.assistant.handle(original);
    await f.assistant.handle(original);
    await f.assistant.handle(dm("adult mode status",{messageId:"1416041303707353122"}));
    assert.equal(f.sent.length,2);
    assert.match(f.sent[1].text,/Adult Mode is ON/);
  } finally { await f.close(); }
});

// Never-silent regression suite (2026-12-21 Hello got no reply): every
// post-claim exit must produce a visible honest failure message.
test("unavailable invoke replies honestly instead of going silent", async () => {
  const f = await fixture("owner", {
    async invokeCommunityAssistant() { return { status: "unavailable", reason: "Stellar Core assistant runtime is unavailable" }; },
  });
  try {
    await f.assistant.handle(dm("Hello"));
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text, /didn't go through/);
    assert.match(f.sent[0].text, /unavailable/);
  } finally { await f.close(); }
});

test("failed and dead-letter jobs reply honestly with the provider detail", async () => {
  for (const state of ["failed", "dead-letter"]) {
    const f = await fixture("owner", {
      async getExecutionJob() {
        return { billedUserId: "canonical-owner", state, attempt: 3,
          error: { code: "provider-failure", message: "All chat providers failed: venice returned 402", retryable: true } };
      },
    });
    try {
      await f.assistant.handle(dm("Hello"));
      assert.equal(f.sent.length, 1, state);
      assert.match(f.sent[0].text, /didn't go through/);
      assert.match(f.sent[0].text, /venice returned 402/);
    } finally { await f.close(); }
  }
});

test("empty success replies honestly instead of going silent", async () => {
  const f = await fixture("owner", {
    async getExecutionJob() { return { billedUserId: "canonical-owner", state: "succeeded", result: { text: "  " } }; },
  });
  try {
    await f.assistant.handle(dm("Hello"));
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text, /empty reply/);
  } finally { await f.close(); }
});

test("invoke throw and poll throw both reply honestly", async () => {
  const invokeFails = await fixture("owner", {
    async invokeCommunityAssistant() { throw new Error("SPMT unreachable"); },
  });
  try {
    await invokeFails.assistant.handle(dm("Hello"));
    assert.equal(invokeFails.sent.length, 1);
    assert.match(invokeFails.sent[0].text, /didn't go through/);
  } finally { await invokeFails.close(); }

  const pollFails = await fixture("owner", {
    async getExecutionJob() { throw new Error("job read failed"); },
  });
  try {
    await pollFails.assistant.handle(dm("Hello"));
    assert.equal(pollFails.sent.length, 1);
    assert.match(pollFails.sent[0].text, /didn't go through/);
  } finally { await pollFails.close(); }
});

test("slow job continues in background past the sync wait and still replies", async () => {
  let polls = 0;
  const f = await fixture("owner", {
    async getExecutionJob() {
      polls += 1;
      return polls < 40
        ? { billedUserId: "canonical-owner", state: "running", attempt: 1 }
        : { billedUserId: "canonical-owner", state: "succeeded", result: { text: "Late but here.", provider: "gemini", model: "gemini-2.5-flash" } };
    },
  }, { waitMs: 10, backgroundWaitMs: 5_000 });
  try {
    await f.assistant.handle(dm("Hello"));
    assert.equal(f.sent.length, 0, "sync wait elapsed without blocking on the job");
    await f.assistant.whenIdle();
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].text, "Late but here.");
  } finally { await f.close(); }
});

test("job still running at the total budget gets a timeout reply, never silence", async () => {
  const f = await fixture("owner", {
    async getExecutionJob() { return { billedUserId: "canonical-owner", state: "queued", attempt: 2 }; },
  }, { waitMs: 10, backgroundWaitMs: 60 });
  try {
    await f.assistant.handle(dm("Hello"));
    await f.assistant.whenIdle();
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text, /timed out/);
  } finally { await f.close(); }
});
