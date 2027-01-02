import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { buildChatChainFromEnv } from "@spmt/stellar-core";

// Apollo receiver for the donor StreamWeaver route
// POST /api/internal/lost-signal/transmission. The request, prompt, packet
// schema, response shape, and legacy x-spmt-key authorization follow the
// donor route. Generation uses Apollo's existing strict-free chat chain
// instead of the donor tenant-configured provider road; Apollo has no
// per-tenant provider configuration for this call, so the donor
// SIGNAL_TWITCH_TENANT_ID selection is not carried. The universal header
// remains only until the scoped signal:generate identity lands.

export const LOST_SIGNAL_INTERNAL_TRANSMISSION_PATH = "/api/internal/lost-signal/transmission";

export interface LostSignalTransmissionPacketV1 {
  fragments: string[];
  message: string[];
}

export type LostSignalTextGenerator = (input: {
  systemPrompt: string;
  prompt: string;
  signal: AbortSignal;
}) => Promise<string>;

export interface LostSignalTransmissionOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  generateText?: LostSignalTextGenerator;
  timeoutMs?: number;
}

const SYSTEM_PROMPT = `You generate fictional intercepted transmissions for a replayable science-fiction radio puzzle called THE LOST SIGNAL.

The game presents itself as ominous, dangerous, mysterious cosmic technology. The punchline is that after the player spends several minutes stabilizing an apparently critical deep-space transmission, the actual message is unexpectedly mundane, stupid, petty, bureaucratic, or ridiculous.

The joke comes from CONTRAST: serious cryptic setup -> completely unimpressive transmission.

RULES:
1. Create exactly 5 short radio fragments.
2. Each fragment must be 2-7 words and should sound alarming, cryptic, technical, or important.
3. The fragments must subtly foreshadow the final joke without revealing it.
4. Create a final decoded transmission of 1-4 short sentences.
5. The final transmission must be funny because it is dramatically less important than the buildup suggested.
6. Keep the humor PG-13 and suitable for a public community.
7. No sexual content, hate, harassment, politics, real-world tragedies, self-harm, graphic violence, or attacks on real people.
8. Do not use copyrighted characters or recognizable quotations.
9. Avoid current events and time-sensitive references.
10. Do not explain the joke and do not mention being an AI.
11. Do not use the spacecraft extended-warranty joke; that is reserved as a legacy fallback callback.
12. Favor wrong numbers, delivery notices, automated notices, petty arguments, cosmic bureaucracy, mundane emergencies, alien spam, accidental personal messages, or similarly ridiculous communication.
13. Keep every line concise enough to sound good through a robotic radio voice.

REPLAY PERSONALITY:
- previous wins 0-1: believable mundane interstellar spam or wrong-number transmissions.
- previous wins 2-4: stranger and more absurd.
- previous wins 5-8: bizarre bureaucracy, petty senders, or increasingly confused communications.
- previous wins 9+: occasionally let the sender seem vaguely aware that someone keeps intercepting these messages or that an absurd amount of effort was spent receiving them, but never mention game mechanics directly.

Return ONLY valid JSON in this exact schema:
{"fragments":["fragment one","fragment two","fragment three","fragment four","fragment five"],"message":["line one","optional line two","optional line three","optional line four"]}`;

function sendJson(response: ServerResponse, status: number, body: Record<string, unknown>): true {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(body));
  return true;
}

function legacyAuthorized(request: IncomingMessage, env: NodeJS.ProcessEnv): boolean {
  const expected = String(env.SPMT_SYSTEM_KEY || env.SYSTEM_API_KEY || "").trim();
  const provided = String(request.headers["x-spmt-key"] || "").trim();
  if (!expected || !provided) return false;
  const expectedBytes = Buffer.from(expected);
  const providedBytes = Buffer.from(provided);
  return expectedBytes.length === providedBytes.length && timingSafeEqual(expectedBytes, providedBytes);
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 16_384) throw new Error("Lost Signal request is too large");
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function parseRequest(body: unknown): { wins: number; runSeed: string } | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const record = body as Record<string, unknown>;
  const wins = record.wins === undefined ? 0 : record.wins;
  const runSeed = record.runSeed === undefined ? "" : record.runSeed;
  if (!Number.isInteger(wins) || (wins as number) < 0 || (wins as number) > 99) return undefined;
  if (typeof runSeed !== "string" || runSeed.trim().length > 120) return undefined;
  return { wins: wins as number, runSeed: runSeed.trim() };
}

function parsePacket(text: string): LostSignalTransmissionPacketV1 {
  const cleaned = String(text || "").replace(/```(?:json)?/gi, "").replace(/```/g, "").trim();
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first < 0 || last <= first) throw new Error("Lost Signal AI returned no JSON object");
  const parsed = JSON.parse(cleaned.slice(first, last + 1)) as Record<string, unknown>;
  const fragments = parsed.fragments;
  const message = parsed.message;
  if (!Array.isArray(fragments) || fragments.length !== 5
    || fragments.some((line) => typeof line !== "string" || line.trim().length < 2 || line.trim().length > 80)) {
    throw new Error("Lost Signal AI returned an invalid transmission packet");
  }
  if (!Array.isArray(message) || message.length < 1 || message.length > 4
    || message.some((line) => typeof line !== "string" || line.trim().length < 1 || line.trim().length > 180)) {
    throw new Error("Lost Signal AI returned an invalid transmission packet");
  }
  return {
    fragments: fragments.map((line) => (line as string).trim()),
    message: message.map((line) => (line as string).trim()),
  };
}

export class LostSignalTransmissionReceiver {
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly generateText: LostSignalTextGenerator | undefined;
  private readonly timeoutMs: number;
  private chain: ReturnType<typeof buildChatChainFromEnv>["chain"] | undefined;
  private chainBuilt = false;

  constructor(options: LostSignalTransmissionOptions = {}) {
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl;
    this.generateText = options.generateText;
    this.timeoutMs = options.timeoutMs ?? 6_500;
  }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (request.method !== "POST" || url.pathname !== LOST_SIGNAL_INTERNAL_TRANSMISSION_PATH) return false;
    if (!legacyAuthorized(request, this.env)) {
      return sendJson(response, 401, { ok: false, error: "SPMT service authentication required", code: "UNAUTHORIZED" });
    }
    const parsed = parseRequest(await readJsonBody(request).catch(() => null));
    if (!parsed) {
      return sendJson(response, 400, { ok: false, error: "Invalid Lost Signal request", code: "INVALID_BODY" });
    }
    const prompt = [
      `PLAYER PREVIOUS WINS: ${parsed.wins}`,
      `RANDOM RUN SEED: ${parsed.runSeed || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`,
      "Generate one fresh transmission packet now. Avoid repeating obvious stock jokes.",
    ].join("\n");
    try {
      const text = await this.generate(prompt);
      return sendJson(response, 200, { ok: true, packet: parsePacket(text), source: "ai" });
    } catch (error) {
      console.warn("[LostSignalAI] generation failed", error);
      return sendJson(response, 502, { ok: false, error: "Lost Signal transmission generation unavailable", code: "AI_GENERATION_FAILED" });
    }
  }

  private async generate(prompt: string): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      if (this.generateText) {
        return await this.generateText({ systemPrompt: SYSTEM_PROMPT, prompt, signal: controller.signal });
      }
      if (!this.chainBuilt) {
        this.chainBuilt = true;
        this.chain = buildChatChainFromEnv(this.env, {
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        }).chain;
      }
      if (!this.chain) throw new Error("No strict-free chat provider is configured");
      const completion = await this.chain.complete([
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ], { maxTokens: 360, temperature: 1.05, signal: controller.signal });
      return completion.text;
    } finally {
      clearTimeout(timeout);
    }
  }
}
