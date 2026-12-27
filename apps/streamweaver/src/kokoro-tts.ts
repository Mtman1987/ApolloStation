import { normalizeTextForTTS } from "./tts-text.js";

/**
 * Hosted Kokoro TTS client, ported from the donor StreamWeaver free-TTS
 * behavior (functionality only; no donor UI or base code):
 *
 * - CPU inference is serialized through a bounded queue so one chat burst
 *   cannot stack unbounded synthesis work on a small hosted node.
 * - A failed worker cools down instead of being retried on every message.
 * - Voice fallback happens only when the worker rejects the voice itself
 *   (400/404/422). Timeouts, rate limits, and 5xx describe the worker, so
 *   retrying them with every fallback voice would only multiply the outage.
 * - The worker address is restricted to an internal service (loopback or a
 *   single-label container hostname on port 8080). A stale or arbitrary
 *   remote URL is never honored, so speech text cannot be sent to a public
 *   endpoint by configuration drift.
 * - Returned audio is validated as WAV before it is handed to a player.
 *
 * This client talks to the internal Kokoro worker directly. The normal
 * Apollo speech path still goes through the metered Stellar speech job;
 * this exists for worker-adjacent callers that already own that boundary.
 */

export const STREAMWEAVER_KOKORO_FALLBACK_VOICES = ["af_heart", "af_bella", "am_michael"] as const;
export const STREAMWEAVER_KOKORO_DEFAULT_VOICE = "kokoro:af_heart";

export interface StreamWeaverKokoroOptions {
  /** Internal worker origin, e.g. http://127.0.0.1:8080 or http://stellar-kokoro:8080. */
  origin?: string;
  /** Optional internal service token. Sent as a bearer header, never logged or returned. */
  token?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  maxPending?: number;
  attemptTimeoutMs?: number;
  queueWaitMs?: number;
  cooldownMs?: number;
}

export interface StreamWeaverKokoroResult {
  ok: boolean;
  /** data:audio/wav;base64,... when ok, otherwise empty. */
  audioDataUri: string;
  /** Canonical kokoro:<voice> actually used, when ok. */
  voice?: string;
  /** True when a fallback voice succeeded after the requested voice was rejected. */
  usedFallback: boolean;
  attempts: number;
  /** Safe diagnostic for owner surfaces; never contains text or credentials. */
  failure?: string;
}

export interface StreamWeaverKokoroStatus {
  origin: string;
  pendingRequests: number;
  coolingDownSeconds: number;
  lastFailure: string;
}

const DEFAULT_ORIGIN = "http://127.0.0.1:8080";

/** Accept only the internal Kokoro service shape; reject anything public. */
export function resolveStreamWeaverKokoroOrigin(configured?: string): string {
  if (configured) {
    try {
      const url = new URL(configured);
      const internalHost =
        url.hostname === "127.0.0.1" ||
        url.hostname === "localhost" ||
        /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(url.hostname);
      if (
        url.protocol === "http:" &&
        internalHost &&
        url.port === "8080" &&
        !url.username &&
        !url.password &&
        (url.pathname === "/" || url.pathname === "")
      ) {
        return url.origin;
      }
    } catch {
      // Fall through to the safe in-process worker address below.
    }
  }
  return DEFAULT_ORIGIN;
}

/** Strip the canonical kokoro: prefix; return undefined for non-Kokoro voices. */
export function streamWeaverKokoroVoiceName(voice: string): string | undefined {
  const value = String(voice ?? "").trim();
  const name = value.startsWith("kokoro:") ? value.slice("kokoro:".length) : value;
  return /^[a-z]{2}_[a-z0-9_]+$/.test(name) ? name : undefined;
}

function shouldTryAnotherVoice(status: number): boolean {
  return status === 400 || status === 404 || status === 422;
}

export class StreamWeaverKokoroTts {
  private readonly origin: string;
  private readonly token: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly maxPending: number;
  private readonly attemptTimeoutMs: number;
  private readonly queueWaitMs: number;
  private readonly cooldownMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private unavailableUntil = 0;
  private lastFailure = "";

  constructor(options: StreamWeaverKokoroOptions = {}) {
    this.origin = resolveStreamWeaverKokoroOrigin(options.origin);
    this.token = options.token || undefined;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.maxPending = options.maxPending ?? 8;
    this.attemptTimeoutMs = options.attemptTimeoutMs ?? 12_000;
    this.queueWaitMs = options.queueWaitMs ?? 45_000;
    this.cooldownMs = options.cooldownMs ?? 60_000;
  }

  status(): StreamWeaverKokoroStatus {
    return {
      origin: this.origin,
      pendingRequests: this.pending,
      coolingDownSeconds: Math.max(0, Math.ceil((this.unavailableUntil - this.now()) / 1000)),
      lastFailure: this.lastFailure,
    };
  }

  /**
   * Synthesize speech. With strictVoice, only the requested voice is tried
   * (voice-test surfaces); otherwise a rejected voice falls back through
   * the donor's free Kokoro voices.
   */
  async synthesize(text: string, voice: string = STREAMWEAVER_KOKORO_DEFAULT_VOICE, strictVoice = false): Promise<StreamWeaverKokoroResult> {
    const spokenText = normalizeTextForTTS(String(text ?? "")).slice(0, 2000);
    const requested = streamWeaverKokoroVoiceName(voice);
    if (!spokenText) return this.failure(0, "There is no speakable text after removing emotes and emoji");
    if (!requested) return this.failure(0, "Voice is not a Kokoro voice");
    if (this.now() < this.unavailableUntil) return this.failure(0, "Worker is cooling down after previous failures.");
    if (this.pending >= this.maxPending) return this.failure(0, "Free speech queue is full.");

    const enqueuedAt = this.now();
    this.pending++;
    const task = this.queue.then(() => this.run(spokenText, requested, strictVoice, enqueuedAt));
    this.queue = task.catch(() => undefined);
    try {
      return await task;
    } finally {
      this.pending--;
    }
  }

  private failure(attempts: number, failure: string): StreamWeaverKokoroResult {
    this.lastFailure = failure;
    return { ok: false, audioDataUri: "", usedFallback: false, attempts, failure };
  }

  private async run(text: string, requested: string, strictVoice: boolean, enqueuedAt: number): Promise<StreamWeaverKokoroResult> {
    if (this.now() < this.unavailableUntil) return this.failure(0, "Worker is cooling down after previous failures.");
    if (this.now() - enqueuedAt > this.queueWaitMs) return this.failure(0, "Request waited too long in the free speech queue.");

    const voices = strictVoice
      ? [requested]
      : [requested, ...STREAMWEAVER_KOKORO_FALLBACK_VOICES.filter((candidate) => candidate !== requested)];
    const failures: string[] = [];

    for (const candidate of voices) {
      let responseStatus = 0;
      try {
        const response = await this.fetchImpl(new URL("/v1/audio/speech", this.origin), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
          },
          body: JSON.stringify({ input: text, voice: candidate }),
          signal: AbortSignal.timeout(this.attemptTimeoutMs),
        });
        responseStatus = response.status;
        if (!response.ok || !String(response.headers.get("content-type")).startsWith("audio/wav")) {
          throw new Error(`HTTP ${response.status}: invalid free voice response`);
        }
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length < 44 || bytes.subarray(0, 4).toString() !== "RIFF") {
          throw new Error("Free voice worker returned invalid audio");
        }
        this.unavailableUntil = 0;
        this.lastFailure = "";
        return {
          ok: true,
          audioDataUri: `data:audio/wav;base64,${bytes.toString("base64")}`,
          voice: `kokoro:${candidate}`,
          usedFallback: candidate !== requested,
          attempts: failures.length + 1,
        };
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        failures.push(`${candidate}: ${err.name} ${err.message.slice(0, 160)}`);
        this.lastFailure = failures[failures.length - 1]!;
        if (!shouldTryAnotherVoice(responseStatus)) break;
      }
    }

    this.unavailableUntil = this.now() + this.cooldownMs;
    return this.failure(
      failures.length,
      failures.join(" | ").slice(0, 500) || "All free voice attempts failed.",
    );
  }
}

export interface StreamWeaverMeteredKokoroSayInput {
  tenantId: string;
  billedUserId: string;
  /** Idempotency key for this say; a repeat returns the first result. */
  requestId: string;
  text: string;
  voice?: string;
  strictVoice?: boolean;
  /**
   * Records one hosted-worker-minutes unit for the billed user. Called
   * exactly once per requestId, before synthesis, so direct Kokoro speech
   * can never bypass the metered say path. Throwing refuses the say.
   */
  meter: (charge: { tenantId: string; billedUserId: string; meteredResource: "hosted-worker-minutes"; usageQuantity: 1; requestId: string }) => Promise<void> | void;
}

/**
 * Metered say boundary for the direct Kokoro client: the same charge the
 * Stellar speech job records, applied before any synthesis, deduplicated
 * by requestId so a retried say is neither double-charged nor re-spoken.
 */
export class StreamWeaverMeteredKokoroSay {
  private readonly completed = new Map<string, Promise<StreamWeaverKokoroResult>>();
  constructor(private readonly kokoro: StreamWeaverKokoroTts) {}
  async say(input: StreamWeaverMeteredKokoroSayInput): Promise<StreamWeaverKokoroResult> {
    const tenantId = String(input.tenantId ?? "").trim();
    const billedUserId = String(input.billedUserId ?? "").trim();
    const requestId = String(input.requestId ?? "").trim();
    if (!tenantId || !billedUserId || !requestId) throw new Error("Metered speech needs a tenant, a billed user, and a request id");
    const key = `${tenantId.length}:${tenantId}:${requestId}`;
    const prior = this.completed.get(key);
    if (prior) return prior;
    const task = (async () => {
      await input.meter({ tenantId, billedUserId, meteredResource: "hosted-worker-minutes", usageQuantity: 1, requestId });
      return this.kokoro.synthesize(input.text, input.voice ?? STREAMWEAVER_KOKORO_DEFAULT_VOICE, input.strictVoice ?? false);
    })();
    this.completed.set(key, task);
    if (this.completed.size > 512) this.completed.delete(this.completed.keys().next().value as string);
    return task;
  }
}
