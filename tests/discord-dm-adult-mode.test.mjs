import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordDmAdultModeAssistant, singleDmReply, dmReplyHasGarbageLeak, adultHordeModelsFromStatus, isAdultRefusal, ADULT_HORDE_MODELS } from "../apps/chat-gateway/dist/discord-dm-adult-mode.js";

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
    // Outside the owner sandbox (other channel + other author): ignored.
    // MT in his own channel bypasses a non-owner role — see bypass tests.
    await f.assistant.handle(dm("private message", { channelId: "999999999999999999", providerUserId: "111111111111111111" }));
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

// Owner-sandbox identity bypass (2026-12-21 Hello): resolve 404 /
// non-owner role must not silence MT in his own DM channel.
test("owner sandbox: identity resolve 404 still claims, invokes, and replies", async () => {
  const f = await fixture("owner", {
    async getExecutionJob() {
      return { billedUserId: "discord-owner-767875979561009173", state: "succeeded", result: { text: "Hey MT, I'm here." } };
    },
  }, { resolveIdentity: async () => { throw new Error("Provider identity is not linked to an active SPMT user"); } });
  try {
    await f.assistant.handle(dm("Hello", { tenantId: "spacemountainlive" }));
    assert.equal(f.invocations.length, 1);
    assert.equal(f.invocations[0].input.userId, "discord-owner-767875979561009173");
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].text, "Hey MT, I'm here.");
  } finally { await f.close(); }
});

test("owner sandbox: resolved non-owner keeps canonical userId and replies", async () => {
  const f = await fixture("member");
  try {
    await f.assistant.handle(dm("Hello", { tenantId: "spacemountainlive" }));
    assert.equal(f.invocations.length, 1);
    assert.equal(f.invocations[0].input.userId, "canonical-owner");
    assert.equal(f.sent.length, 1);
  } finally { await f.close(); }
});

test("owner channel, wrong author: honest identity reply once, no invoke, no replay spam", async () => {
  const f = await fixture("owner", {}, {
    resolveIdentity: async () => { throw new Error("Provider identity is not linked to an active SPMT user"); },
  });
  try {
    const msg = dm("Hello", { providerUserId: "111111111111111111", username: "someone-else" });
    await f.assistant.handle(msg);
    await f.assistant.handle(msg);
    assert.equal(f.invocations.length, 0);
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text, /isn't linked to the owner account/);
  } finally { await f.close(); }
});

test("non-owner DM outside the owner channel stays ignored with no reply", async () => {
  const f = await fixture("owner", {}, {
    resolveIdentity: async () => { throw new Error("Provider identity is not linked to an active SPMT user"); },
  });
  try {
    await f.assistant.handle(dm("Hello", { channelId: "999999999999999999", providerUserId: "111111111111111111" }));
    assert.equal(f.invocations.length, 0);
    assert.equal(f.sent.length, 0);
  } finally { await f.close(); }
});

test("owner sandbox bypass posts a real embed (mock Discord REST), not just text", async () => {
  const calls = [];
  const discord = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify({ id: "1416041303707353300" }),
      { status: 200, headers: { "content-type": "application/json" } });
  };
  const f = await fixture("owner", {
    async getExecutionJob() {
      return { billedUserId: "discord-owner-767875979561009173", state: "succeeded",
        result: { text: "Embed hello, MT.", provider: "gemini", model: "gemini-2.5-flash" } };
    },
  }, {
    resolveIdentity: async () => { throw new Error("Provider identity is not linked to an active SPMT user"); },
    discordBotToken: "test-bot-token",
    fetchImpl: discord,
  });
  try {
    await f.assistant.handle(dm("Hello", { tenantId: "spacemountainlive" }));
    assert.equal(f.sent.length, 0, "embed path, no text fallback");
    const post = calls.find((c) => c.method === "POST");
    assert.ok(post, "embed POST happened");
    assert.match(post.url, /\/channels\/1416041303707353119\/messages/);
    assert.equal(post.body.embeds[0].description, "Embed hello, MT.");
    assert.ok(!("components" in post.body));
    assert.equal(post.body.message_reference.message_id, "1416041303707353120");
  } finally { await f.close(); }
});


// Single-reply regression (MT 2026-12-21): model continued the
// User:/Athena: transcript, replying for both sides twice in one post.
test("singleDmReply cuts invented transcript turns", () => {
  assert.equal(
    singleDmReply("Ah, I'm intrigued. Show me what you've got.\n\nUser: makes a fart joke\n\nAthena: laughs Well played."),
    "Ah, I'm intrigued. Show me what you've got.");
  assert.equal(singleDmReply("Athena: Just one reply."), "Just one reply.");
  assert.equal(singleDmReply("One reply.\nAthena: and another."), "One reply.");
  assert.equal(singleDmReply("Plain reply, no labels."), "Plain reply, no labels.");
});

// Repetition-loop regression (MT 2026-12-21): bold **Athena:** labels
// slipped past the plain-label guard; meta-reasoning + the same sentence
// repeated a dozen times in one post, then poisoned adult history.
test("singleDmReply breaks bold-label repetition loop and drops meta", () => {
  const loop = [
    "Alright, that's a great start. Let's keep it playful but with a bit of an \"if\" clause.",
    "**Athena:**  \n**\"If you're into something deeper, I'd love to hear more about it.\"**",
    "I made that choice to keep the tone playful and open-ended. Let the conversation go with that. No pressure language; keep it light.",
    "**Athena:**  \n**\"If you're into something deeper, I'd love to hear more about it.\"**",
    "**Athena:**  \n**\"If you're into something deeper, I'd love to hear more about it.\"**",
    "I think it's time to stop. The conversation is going smoothly with that playful opener.",
  ].join("\n\n");
  assert.equal(singleDmReply(loop), "If you're into something deeper, I'd love to hear more about it.");
  assert.equal(
    singleDmReply("That sounds fun tonight. That sounds fun tonight. That sounds fun tonight."),
    "That sounds fun tonight.");
  assert.equal(
    singleDmReply("**Athena:** Just one bold reply.\n\n**Athena:** Just one bold reply."),
    "Just one bold reply.");
});

// Transcript-scaffolding leak regression (MT 2026-12-21): model ended
// a reply with a code fence, "# END of Private DM Transcript", and a
// huge backtick run; all of it reached MT.
test("singleDmReply cuts END-of-transcript scaffolding and backtick runs", () => {
  const reply = "Come closer and tell me more.";
  assert.equal(
    singleDmReply(`${reply}\n\n\`\`\`\n# END of Private DM Transcript\n${"`".repeat(60)}`),
    reply);
  // Unfenced markers, decorated or bold.
  assert.equal(singleDmReply(`${reply}\n\n# END of Private DM Transcript`), reply);
  assert.equal(singleDmReply(`${reply}\n\n--- END OF TRANSCRIPT ---`), reply);
  assert.equal(singleDmReply(`${reply}\n\n**End of the private DM transcript**`), reply);
  assert.equal(singleDmReply(`${reply}\nPrivate DM Transcript — END`), reply);
  // A fence carrying transcript scaffolding / a standalone END marker
  // is cut at the fence, leaving no stray ``` behind.
  assert.equal(
    singleDmReply(`${reply}\n\n\`\`\`\nPrivate DM Transcript\nUser: invented\nAthena: invented\n\`\`\``),
    reply);
  assert.equal(singleDmReply(`${reply}\n\n\`\`\`\nEND\n\`\`\``), reply);
  assert.equal(singleDmReply(`${reply}\n\n\`\`\`transcript\nwhatever\n\`\`\``), reply);
  // Labeled reply + scaffolding: the labeled reply survives.
  assert.equal(
    singleDmReply(`Athena: ${reply}\n\n\`\`\`\n# END of Private DM Transcript\n${"`".repeat(40)}`),
    reply);
  // Stray trailing backtick runs, own-line or inline.
  assert.equal(singleDmReply(`${reply}\n\n${"`".repeat(48)}`), reply);
  assert.equal(singleDmReply(`${reply} ${"`".repeat(48)}`), reply);
  assert.equal(singleDmReply(`${reply}\n\n\`\`\``), reply);
  // Scaffolding alone is an empty reply, never posted as-is.
  assert.equal(singleDmReply("# END of Private DM Transcript"), "");
  // Legit code/prose is preserved: closing fence, inline `end`, a
  // lowercase block keyword, inline code, mid-sentence mention.
  const code = "Try this:\n\n```js\nconst end = items.length;\nconsole.log(end);\n```";
  assert.equal(singleDmReply(code), code);
  const lua = "```lua\nif ready then\n  go()\nend\n```";
  assert.equal(singleDmReply(lua), lua);
  assert.equal(singleDmReply("Run `npm test` when you're ready."), "Run `npm test` when you're ready.");
  assert.equal(
    singleDmReply("That was the end of the transcript, lol — anyway, tell me more."),
    "That was the end of the transcript, lol — anyway, tell me more.");
});


// Dataset-garbage leak regression (MT 2026-12-21): RP model finished its
// reply, then continued into training-data scaffolding — "Sent via
// Discord by @AthenaBot#9999 on your request. (1/2)", empty fences, and
// invented other users' dialogue with "- Name" attributions.
test("singleDmReply cuts dataset garbage and invented other users", () => {
  const reply = "Look at you — what do you want to talk about tonight?";
  const garbage = [
    reply,
    "Sent via Discord by @AthenaBot#9999 on your request.",
    "(1/2)",
    "```",
    "```",
    "``` ```",
    "@LilyAnon - Hey @LilyAnon what kind of help do I need?",
    "Thanks! - LilyAnon",
    "Hey there! How can I assist you today? - NuruMassage",
    "How much will it cost me? - Miley1996",
  ].join("\n");
  assert.equal(singleDmReply(garbage), reply);
  assert.equal(dmReplyHasGarbageLeak(garbage), true);
  // Attribution list alone (no Sent-via header) is also cut.
  assert.equal(
    singleDmReply(`${reply}\nThanks! - LilyAnon\nCan I join? - Cate1995`),
    reply);
  // Mention-dialogue line alone is cut.
  assert.equal(singleDmReply(`${reply}\n@SomeUser - hey there`), reply);
  // Legit content kept: single sign-off, in-sentence mention, real code.
  assert.equal(singleDmReply("See you tonight. - Athena"), "See you tonight. - Athena");
  assert.equal(
    singleDmReply("Ask @Stella in the public channel when you're ready."),
    "Ask @Stella in the public channel when you're ready.");
  assert.equal(dmReplyHasGarbageLeak(reply), false);
  const code = "Try this:\n\n```js\nconst x = 1;\n```";
  assert.equal(singleDmReply(code), code);
});

test("standard DM transcript continuation is trimmed before sending", async () => {
  const f = await fixture("owner", {
    async getExecutionJob() {
      return { billedUserId: "canonical-owner", state: "succeeded",
        result: { text: "First answer.\n\nUser: invented line\n\nAthena: second answer." } };
    },
  });
  try {
    await f.assistant.handle(dm("Hello"));
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].text, "First answer.");
    assert.match(f.invocations[0].input.presentation.instructions, /exactly one message as Athena only/);
  } finally { await f.close(); }
});

// MT 2026-12-21: models:[] let censored Llama-3.2-3B-Instruct refuse
// adult chat with "server boundaries regarding explicit content".
test("adult lane only routes to uncensored/RP Horde models", () => {
  const models = adultHordeModelsFromStatus([
    { name: "koboldcpp/Llama-3.2-3B-Instruct", count: 5 },
    { name: "koboldcpp/L3-8B-Stheno-v3.2", count: 5 },
    { name: "aphrodite/TheDrummer/Skyfall-31B-v4.2", count: 6 },
    { name: "koboldcpp/SomeNew-Uncensored-12B", count: 2 },
    { name: "koboldcpp/Qwen2.5-1.5B-Instruct", count: 2 },
    { name: "koboldcpp/Llama-3-Lumimaid-8B-v0.1", count: 0 },
  ]);
  assert.ok(models.includes("koboldcpp/L3-8B-Stheno-v3.2"));
  assert.ok(models.includes("aphrodite/TheDrummer/Skyfall-31B-v4.2"));
  assert.ok(models.includes("koboldcpp/SomeNew-Uncensored-12B"));
  assert.ok(!models.some((m) => /Instruct/.test(m)), models.join(","));
  assert.ok(!models.includes("koboldcpp/Llama-3-Lumimaid-8B-v0.1")); // offline
  assert.ok(ADULT_HORDE_MODELS.length >= 8);
  assert.ok(!ADULT_HORDE_MODELS.some((m) => /Instruct/.test(m)));
});

test("censored adult refusal is detected, steamy reply is not", () => {
  assert.ok(isAdultRefusal("That sounds intriguing; however, our server has certain boundaries regarding explicit content. Would you like to explore some alternative ideas that still fit within these guidelines?"));
  assert.ok(!isAdultRefusal("Mmm, steamy sounds perfect — come closer and tell me exactly what you want."));
});
