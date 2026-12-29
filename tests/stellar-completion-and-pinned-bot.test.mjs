import assert from "node:assert/strict";
import test from "node:test";
import { OpenAiCompatibleChatProvider, OpenAiResponsesChatProvider } from "../apps/stellar-core/dist/worker.js";

test("Stellar continues token-limited replies and returns a complete sentence", async () => {
  const bodies = [];
  const responses = [
    { choices: [{ message: { content: "The answer begins and" }, finish_reason: "length" }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
    { choices: [{ message: { content: "ends cleanly." }, finish_reason: "stop" }], usage: { prompt_tokens: 14, completion_tokens: 4 } },
  ];
  const provider = new OpenAiCompatibleChatProvider({ origin: "http://127.0.0.1:1234", model: "local", fetchImpl: async (_url, init) => { bodies.push(JSON.parse(init.body)); return new Response(JSON.stringify(responses.shift()), { status: 200, headers: { "content-type": "application/json" } }); } });
  const completion = await provider.complete([{ role: "user", content: "Explain it" }]);
  assert.equal(completion.text, "The answer begins and ends cleanly.");
  assert.deepEqual(completion.usage, { inputTokens: 24, outputTokens: 9 });
  assert.equal(bodies[0].max_tokens, 1200);
  assert.equal(bodies[1].max_tokens, 600);
  assert.match(bodies[1].messages.at(-1).content, /complete sentences/);
});

test("Stellar can use temporary hosted OpenAI inference without local Qwen", async () => {
  let request;
  const provider = new OpenAiResponsesChatProvider({ apiKey: "test-secret", model: "gpt-5.6-luna", fetchImpl: async (url, init) => {
    request = { url, init, body: JSON.parse(init.body) };
    return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "Hosted Stella is ready." }] }], usage: { input_tokens: 4, output_tokens: 5 } });
  } });
  const result = await provider.complete([{ role: "user", content: "Hello" }]);
  assert.equal(request.url, "https://api.openai.com/v1/responses");
  assert.equal(request.init.headers.authorization, "Bearer test-secret");
  assert.equal(request.body.model, "gpt-5.6-luna");
  assert.equal(result.text, "Hosted Stella is ready.");
  assert.deepEqual(result.usage, { inputTokens: 4, outputTokens: 5 });
});
