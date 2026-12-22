import assert from "node:assert/strict";
import test from "node:test";
import { buildChatChainFromEnv, FallbackChatProvider, HostedChatCompletionsProvider, DEFAULT_CHAT_CHAIN } from "../apps/stellar-core/dist/chat-chain.js";
import { StellarProviderError } from "../apps/stellar-core/dist/worker.js";

const message = [{ role: "user", content: "hello" }];
const ok = (text) => new Response(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 5 } }), { status: 200, headers: { "content-type": "application/json" } });
const fail = (status) => new Response("nope", { status });

test("no keys means no chain, and missing slots are skipped without error", () => {
  const { chain, enabled } = buildChatChainFromEnv({});
  assert.equal(chain, undefined);
  assert.deepEqual(enabled, []);
});

test("only the configured slots are enabled, in default failover order", () => {
  const { enabled } = buildChatChainFromEnv({ GEMINI_API_KEY: "g", TOGETHER_API_KEY: "t" });
  assert.deepEqual(enabled, ["gemini"]);
  assert.deepEqual(DEFAULT_CHAT_CHAIN, ["gemini", "groq", "openrouter", "zai", "cloudflare"]);
});

test("Cloudflare needs both the token and the account id", () => {
  assert.deepEqual(buildChatChainFromEnv({ CLOUDFLARE_API_TOKEN: "x" }).enabled, []);
  assert.deepEqual(buildChatChainFromEnv({ CLOUDFLARE_API_TOKEN: "x", CLOUDFLARE_ACCOUNT_ID: "acct" }).enabled, ["cloudflare"]);
});

test("STELLAR_AI_CHAIN overrides the order and rejects unknown names", () => {
  const env = { GEMINI_API_KEY: "g", GROQ_API_KEY: "q" };
  assert.deepEqual(buildChatChainFromEnv({ ...env, STELLAR_AI_CHAIN: "groq,gemini" }).enabled, ["groq", "gemini"]);
  assert.deepEqual(buildChatChainFromEnv({ ...env, VENICE_API_KEY: "v", STELLAR_AI_CHAIN: "venice,groq,gemini,openai,together" }).enabled, ["groq", "gemini"], "paid providers are dropped, never force-retained");
  assert.throws(() => buildChatChainFromEnv({ ...env, STELLAR_AI_CHAIN: "gemini,bogus" }), /unknown provider "bogus"/);
});

test("a failing provider falls through to the next and then cools down", async () => {
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return url.includes("generativelanguage") ? fail(429) : ok("from groq"); };
  let now = 0;
  const gemini = new HostedChatCompletionsProvider({ name: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKey: "g", model: "m", fetchImpl });
  const groq = new HostedChatCompletionsProvider({ name: "groq", baseUrl: "https://api.groq.com/openai/v1", apiKey: "q", model: "m", fetchImpl });
  const chain = new FallbackChatProvider([{ name: "gemini", provider: gemini }, { name: "groq", provider: groq }], { cooldownMs: 60_000, now: () => now });

  const first = await chain.complete(message);
  assert.equal(first.text, "from groq");
  assert.equal(first.provider, "groq");
  assert.equal(calls.length, 2);

  now = 30_000;
  const second = await chain.complete(message);
  assert.equal(second.provider, "groq");
  assert.equal(calls.length, 3, "gemini is skipped during cooldown");

  now = 61_000;
  await chain.complete(message);
  assert.equal(calls.length, 5, "gemini is retried after cooldown");
});

test("all providers failing raises one retryable error without leaking keys", async () => {
  const fetchImpl = async () => fail(500);
  const provider = new HostedChatCompletionsProvider({ name: "together", baseUrl: "https://api.together.xyz/v1", apiKey: "SECRET-KEY-123", model: "m", fetchImpl });
  const chain = new FallbackChatProvider([{ name: "together", provider }]);
  await assert.rejects(chain.complete(message), (error) => {
    assert.ok(error instanceof StellarProviderError);
    assert.equal(error.retryable, true);
    assert.equal(String(error.message).includes("SECRET-KEY-123"), false);
    return true;
  });
});

test("a cut-off reply is treated as retryable so the next provider answers", async () => {
  const cut = async () => new Response(JSON.stringify({ choices: [{ message: { content: "The answer continues and" }, finish_reason: "length" }] }), { status: 200 });
  const full = async () => ok("Complete answer.");
  const a = new HostedChatCompletionsProvider({ name: "a", baseUrl: "https://a.example/v1", apiKey: "k", model: "m", fetchImpl: cut });
  const b = new HostedChatCompletionsProvider({ name: "b", baseUrl: "https://b.example/v1", apiKey: "k", model: "m", fetchImpl: full });
  const result = await new FallbackChatProvider([{ name: "a", provider: a }, { name: "b", provider: b }]).complete(message);
  assert.equal(result.provider, "b");
});


test("strict-free: Venice/OpenAI/Together keys alone enable nothing", () => {
  const { chain, enabled } = buildChatChainFromEnv({ VENICE_API_KEY: "v", OPENAI_API_KEY: "o", TOGETHER_API_KEY: "t" });
  assert.equal(chain, undefined);
  assert.deepEqual(enabled, []);
});

test("strict-free: paid slot in a stale chain string is skipped, free fallback answers", async () => {
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return ok("fallback answer"); };
  const { chain, enabled } = buildChatChainFromEnv({ VENICE_API_KEY: "v-key", GROQ_API_KEY: "g", STELLAR_AI_CHAIN: "venice,groq" }, { fetchImpl });
  assert.deepEqual(enabled, ["groq"]);
  const result = await chain.complete(message);
  assert.equal(result.provider, "groq");
  assert.equal(result.text, "fallback answer");
  assert.equal(calls.some((url) => url.includes("venice")), false);
});

test("chain result carries provider and model for the DM footer", async () => {
  const fetchImpl = async () => ok("hello from gemini");
  const gemini = new HostedChatCompletionsProvider({ name: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKey: "g", model: "gemini-2.5-flash", fetchImpl });
  const result = await new FallbackChatProvider([{ name: "gemini", provider: gemini }]).complete(message);
  assert.equal(result.provider, "gemini");
  assert.equal(result.model, "gemini-2.5-flash");
});

test("deterministic 404 benches provider for hours, not a minute", async () => {
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return url.includes("generativelanguage") ? fail(404) : ok("from groq"); };
  let now = 0;
  const gemini = new HostedChatCompletionsProvider({ name: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKey: "g", model: "m", fetchImpl });
  const groq = new HostedChatCompletionsProvider({ name: "groq", baseUrl: "https://api.groq.com/openai/v1", apiKey: "q", model: "m", fetchImpl });
  const chain = new FallbackChatProvider([{ name: "gemini", provider: gemini }, { name: "groq", provider: groq }], { cooldownMs: 60_000, now: () => now });
  assert.equal((await chain.complete(message)).text, "from groq");
  now = 61_000; // past the old 60s cooldown
  assert.equal((await chain.complete(message)).text, "from groq");
  assert.equal(calls.filter((u) => u.includes("generativelanguage")).length, 1,
    "404 provider not retried after a minute");
});

test("round-robin: the starting provider rotates per request", async () => {
  const mk = (text) => new HostedChatCompletionsProvider({ name: text, baseUrl: `https://${text}.example/v1`, apiKey: "k", model: "m", fetchImpl: async () => ok(text) });
  const chain = new FallbackChatProvider([{ name: "a", provider: mk("a") }, { name: "b", provider: mk("b") }]);
  assert.equal((await chain.complete(message)).provider, "a");
  assert.equal((await chain.complete(message)).provider, "b");
  assert.equal((await chain.complete(message)).provider, "a");
});

test("all cooling half-open probes the soonest instead of failing outright", async () => {
  let now = 0;
  let aCalls = 0;
  const a = new HostedChatCompletionsProvider({ name: "a", baseUrl: "https://a.example/v1", apiKey: "k", model: "m",
    fetchImpl: async () => { aCalls += 1; return aCalls === 1 ? fail(500) : ok("a is back"); } });
  const b = new HostedChatCompletionsProvider({ name: "b", baseUrl: "https://b.example/v1", apiKey: "k", model: "m",
    fetchImpl: async () => fail(404) });
  const chain = new FallbackChatProvider([{ name: "a", provider: a }, { name: "b", provider: b }], { now: () => now });
  await assert.rejects(chain.complete(message)); // a 500 (60s), b 404 (6h)
  now = 30_000; // both still cooling; soonest is a
  const result = await chain.complete(message);
  assert.equal(result.provider, "a");
  assert.equal(result.text, "a is back");
});

test("400 benches minutes, not hours: one bad request cannot kill the last provider", async () => {
  let now = 0;
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return url.includes("a.example") && calls.filter((u) => u.includes("a.example")).length === 1 ? fail(400) : ok("ok"); };
  const a = new HostedChatCompletionsProvider({ name: "a", baseUrl: "https://a.example/v1", apiKey: "k", model: "m", fetchImpl });
  const b = new HostedChatCompletionsProvider({ name: "b", baseUrl: "https://b.example/v1", apiKey: "k", model: "m", fetchImpl });
  const chain = new FallbackChatProvider([{ name: "a", provider: a }, { name: "b", provider: b }], { now: () => now });
  await chain.complete(message); // a 400s, b answers
  now = 10 * 60_000;
  await chain.complete(message); // rotation starts at b
  await chain.complete(message); // rotation back to a: bench must have expired
  assert.equal(calls.filter((u) => u.includes("a.example")).length, 2);
});
