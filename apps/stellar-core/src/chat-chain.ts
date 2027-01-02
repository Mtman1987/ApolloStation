import { StellarProviderError, type StellarChatCompletionOptionsV1, type StellarChatCompletionV1, type StellarChatMessageV1, type StellarChatProviderV1, looksIncompleteCompletion } from "./worker.js";

/** Default failover order. Providers without a key are skipped, so adding a key later enables it with no code change. */
/**
 * Strict-free chain (MT 2026-12-21: if it isn't free, take it out).
 * Venice/OpenAI/Together are paid per token — Venice balance was $0 and
 * 402'd first on every DM — so they are excluded even if a stale
 * STELLAR_AI_CHAIN or key still names them. Free tiers only: Gemini,
 * Groq, OpenRouter :free models, Cloudflare Workers AI.
 */
export const DEFAULT_CHAT_CHAIN = ["gemini", "groq", "openrouter", "zai", "cloudflare"] as const;
const PAID_PROVIDERS_EXCLUDED = new Set(["venice", "openai", "together"]);
export type ChatChainName = typeof DEFAULT_CHAT_CHAIN[number];

export interface NamedChatProvider { name: string; provider: StellarChatProviderV1; }

/** Hosted OpenAI-compatible chat-completions endpoint (Gemini, Together, Groq, OpenRouter, Cloudflare Workers AI). */
export class HostedChatCompletionsProvider implements StellarChatProviderV1 {
  constructor(private readonly options: { name: string; baseUrl: string; apiKey: string; model: string; headers?: Record<string, string>; fetchImpl?: typeof fetch; timeoutMs?: number }) {
    if (!options.apiKey.trim()) throw new Error(`${options.name} API key is required`);
    if (!options.model.trim()) throw new Error(`${options.name} chat model is required`);
  }
  async healthy() { return true; }
  async complete(messages: StellarChatMessageV1[], options: StellarChatCompletionOptionsV1 = {}): Promise<StellarChatCompletionV1> {
    let response: Response;
    try {
      response = await (this.options.fetchImpl ?? fetch)(`${this.options.baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { accept: "application/json", authorization: `Bearer ${this.options.apiKey}`, "content-type": "application/json", ...this.options.headers },
        body: JSON.stringify({ model: this.options.model, messages, temperature: options.temperature ?? 0.4, max_tokens: options.maxTokens ?? 1_200, stream: false }),
        redirect: "error",
        // 30s per provider: a hung slot must fail over inside the DM poll
        // budget instead of eating it whole (was 120s vs a 90s poll).
        signal: options.signal ? AbortSignal.any([AbortSignal.timeout(this.options.timeoutMs ?? 30_000), options.signal]) : AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
      });
    } catch (error) { throw new StellarProviderError(`${this.options.name} request failed: ${error instanceof Error ? error.message : "network error"}`, true); }
    if (!response.ok) {
      // Keep a short sanitized body snippet + Retry-After so the chain
      // can bench by cause and logs say WHY (a bare status hid three
      // retired-model 404s for a day — MT 2026-12-22). Never the key.
      const detail = (await response.text().catch(() => ""))
        .split(this.options.apiKey).join("[key]").replace(/\s+/g, " ").trim().slice(0, 160);
      const retryAfter = Number(response.headers.get("retry-after") ?? 0);
      throw new StellarProviderError(
        `${this.options.name} returned ${response.status}${detail ? `: ${detail}` : ""}${retryAfter > 0 ? ` retry-after ${retryAfter}s` : ""}`,
        response.status === 408 || response.status === 429 || response.status >= 500);
    }
    const body = await response.json() as { choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }>; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } };
    const text = body.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) throw new StellarProviderError(`${this.options.name} returned no assistant text`, true);
    const finishReason = typeof body.choices?.[0]?.finish_reason === "string" ? body.choices[0].finish_reason : undefined;
    // A cut-off reply is retryable so the chain moves on instead of returning half a sentence.
    if (looksIncompleteCompletion(text, finishReason)) throw new StellarProviderError(`${this.options.name} returned an incomplete response`, true);
    return { text: text.trim(), model: this.options.model, ...(finishReason ? { finishReason } : {}), usage: { inputTokens: typeof body.usage?.prompt_tokens === "number" ? body.usage.prompt_tokens : 0, outputTokens: typeof body.usage?.completion_tokens === "number" ? body.usage.completion_tokens : 0 } };
  }
}

/**
 * Tries providers in order. A failed provider goes on a short cooldown and the next one is tried.
 * Any provider failure (bad key, quota, outage, cut-off reply) moves on; the failed provider cools down for a minute.
 */
export class FallbackChatProvider implements StellarChatProviderV1 {
  private readonly cooldownUntil = new Map<string, number>();
  private cursor = 0;
  constructor(private readonly providers: NamedChatProvider[], private readonly options: { cooldownMs?: number; now?: () => number } = {}) {
    if (providers.length === 0) throw new Error("At least one chat provider is required");
  }
  names() { return this.providers.map(p => p.name); }
  async healthy() { return (await Promise.all(this.providers.map(p => p.provider.healthy()))).some(Boolean); }
  async complete(messages: StellarChatMessageV1[], completionOptions: StellarChatCompletionOptionsV1 = {}): Promise<StellarChatCompletionV1> {
    const now = this.options.now?.() ?? Date.now();
    // Round-robin start (MT doctrine): rotate who answers first so no
    // single free tier drains while the others sit idle. The old fixed
    // order left Cloudflare carrying every reply once the three
    // retired-model slots 404'd, until it cooled too and normal mode
    // failed outright (MT 2026-12-22).
    const start = this.cursor % this.providers.length;
    this.cursor = start + 1;
    const ordered = [...this.providers.slice(start), ...this.providers.slice(0, start)];
    const failures: string[] = [];
    const attempt = async ({ name, provider }: NamedChatProvider): Promise<StellarChatCompletionV1> => {
      try {
        const result = await provider.complete(messages, completionOptions);
        this.cooldownUntil.delete(name);
        return { ...result, provider: name };
      } catch (error) {
        if (!(error instanceof StellarProviderError)) throw error;
        failures.push(error.message);
        console.error(`[stellar-chain] provider ${name} failed, failing over: ${error.message}`);
        this.cooldownUntil.set(name, now + this.benchMs(error.message));
        throw error;
      }
    };
    let attempted = 0;
    for (const entry of ordered) {
      if (completionOptions.signal?.aborted) throw new StellarProviderError("Chat completion aborted", true);
      if ((this.cooldownUntil.get(entry.name) ?? 0) > now) { failures.push(`${entry.name} cooling down`); continue; }
      attempted += 1;
      try { return await attempt(entry); } catch { /* next in rotation */ }
    }
    if (attempted === 0) {
      // Every provider is cooling: a guaranteed failure helps nobody.
      // Half-open probe the soonest-expiring one — benches are our own
      // bookkeeping, and one real attempt beats an honest-sounding
      // dead end when the provider may already be back.
      const soonest = [...ordered].sort(
        (a, b) => (this.cooldownUntil.get(a.name) ?? 0) - (this.cooldownUntil.get(b.name) ?? 0))[0]!;
      console.error(`[stellar-chain] all providers cooling; half-open probing ${soonest.name}`);
      try { return await attempt(soonest); } catch { /* fall through to failure */ }
    }
    throw new StellarProviderError(`All chat providers failed: ${failures.join("; ")}`, true);
  }
  private benchMs(message: string): number {
    const status = Number(/returned (\d{3})/.exec(message)?.[1] ?? 0);
    const retryAfterSec = Number(/retry-after (\d+)s/.exec(message)?.[1] ?? 0);
    if (retryAfterSec > 0) return Math.min(Math.max(retryAfterSec * 1000, 60_000), 24 * 60 * 60_000);
    // Config-dead (bad key / retired model): will not heal in a minute.
    if ([401, 403, 404].includes(status)) return Math.max(this.options.cooldownMs ?? 60_000, 6 * 60 * 60_000);
    // Quota: bench long enough to stop hammering, short enough to
    // retest the same day; the provider's own Retry-After wins above.
    if (status === 429) return this.options.cooldownMs ?? 15 * 60_000;
    // 400 is usually this request (context too long, bad shape), not a
    // dead provider — benching it 6h took the last working provider
    // out for the day over one long prompt (MT 2026-12-22).
    if (status === 400) return this.options.cooldownMs ?? 5 * 60_000;
    return this.options.cooldownMs ?? 60_000;
  }
}

type Env = Record<string, string | undefined>;

/**
 * Builds the chain from environment. Each slot is optional: no key means the slot is skipped.
 */
export function buildChatChainFromEnv(env: Env, options: { fetchImpl?: typeof fetch; localProvider?: StellarChatProviderV1 } = {}): { chain: FallbackChatProvider | undefined; enabled: string[] } {
  // Paid providers are dropped, never force-retained (strict-free).
  const order = (env.STELLAR_AI_CHAIN ?? DEFAULT_CHAT_CHAIN.join(",")).split(",").map(s => s.trim().toLowerCase()).filter(name => name && !PAID_PROVIDERS_EXCLUDED.has(name));
  const providers: NamedChatProvider[] = [];
  const fetchImpl = options.fetchImpl;
  for (const name of order) {
    const provider = slotProvider(name, env, fetchImpl);
    if (provider) providers.push({ name, provider });
    else if (!(DEFAULT_CHAT_CHAIN as readonly string[]).includes(name)) throw new Error(`STELLAR_AI_CHAIN contains unknown provider "${name}"`);
  }
  if (options.localProvider) providers.push({ name: "local", provider: options.localProvider });
  return { chain: providers.length ? new FallbackChatProvider(providers) : undefined, enabled: providers.map(p => p.name) };
}

function slotProvider(name: string, env: Env, fetchImpl: typeof fetch | undefined): StellarChatProviderV1 | undefined {
  const key = (v: string) => env[v]?.trim() ?? "";
  switch (name) {
    case "gemini": return key("GEMINI_API_KEY") ? new HostedChatCompletionsProvider({ name, baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKey: key("GEMINI_API_KEY"), model: env.GEMINI_CHAT_MODEL || "gemini-3.5-flash-lite", ...(fetchImpl ? { fetchImpl } : {}) }) : undefined;
    case "groq": return key("GROQ_API_KEY") ? new HostedChatCompletionsProvider({ name, baseUrl: "https://api.groq.com/openai/v1", apiKey: key("GROQ_API_KEY"), model: env.GROQ_CHAT_MODEL || "openai/gpt-oss-120b", ...(fetchImpl ? { fetchImpl } : {}) }) : undefined;
    case "openrouter": return key("OPENROUTER_API_KEY") ? new HostedChatCompletionsProvider({ name, baseUrl: "https://openrouter.ai/api/v1", apiKey: key("OPENROUTER_API_KEY"), model: env.OPENROUTER_CHAT_MODEL || "openrouter/free", ...(fetchImpl ? { fetchImpl } : {}) }) : undefined;
    case "zai": return key("ZAI_API_KEY") ? new HostedChatCompletionsProvider({ name, baseUrl: "https://api.z.ai/api/paas/v4", apiKey: key("ZAI_API_KEY"), model: env.ZAI_CHAT_MODEL || "glm-4.7-flash", ...(fetchImpl ? { fetchImpl } : {}) }) : undefined;
    case "cloudflare": return key("CLOUDFLARE_API_TOKEN") && key("CLOUDFLARE_ACCOUNT_ID") ? new HostedChatCompletionsProvider({ name, baseUrl: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(key("CLOUDFLARE_ACCOUNT_ID"))}/ai/v1`, apiKey: key("CLOUDFLARE_API_TOKEN"), model: env.CLOUDFLARE_CHAT_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast", ...(fetchImpl ? { fetchImpl } : {}) }) : undefined;
    default: return undefined;
  }
}

