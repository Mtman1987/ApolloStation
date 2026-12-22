// DM/public voice replies (MT 2026-12-21): speaker toggle in the embed
// control strip; while ON every bot reply also arrives as a spoken
// Discord voice note. Strict-free only: Cloudflare Workers AI Aura on
// the existing CLOUDFLARE_* env (free neuron allowance; over the daily
// allowance requests fail, nothing bills on the free plan). MeloTTS is
// NOT used — Cloudflare deprecated it 2026-11-20 (HTTP 410/5028).
// Athena speaks with Aura-2 "athena" (her canonical voice identity);
// Stella public replies use Aura-1 "stella". Output is Ogg/Opus, the
// exact container Discord voice messages want — no transcode needed.
import { normalizeTextForTTS } from "./tts-text.js";

export interface DmVoiceClip {
  bytes: Buffer;
  contentType: string;
  provider: string;
}

/** Clean reply text for speech: no URLs, links, code, or gallery spam. */
export function dmVoiceText(text: string): string {
  const cleaned = normalizeTextForTTS(
    text
      .replace(/\[([^\]]+)\]\((?:https?:\/\/)[^)]+\)/g, "$1")
      .replace(/https?:\/\/\S+/g, " ")
      .replace(/`{1,3}[^`]*`{1,3}/g, " ")
      .replace(/[*_#>]/g, " "),
  ).replace(/\s+/g, " ").trim();
  // Cap spoken length: Aura burns the shared free neuron budget per
  // character, and a voice note is a reply, not an audiobook. Cut on a
  // sentence boundary when possible.
  if (cleaned.length <= 700) return cleaned;
  const cut = cleaned.slice(0, 700);
  const sentence = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return (sentence > 350 ? cut.slice(0, sentence + 1) : cut).trim();
}

export interface DmVoiceOptions {
  scope?: "private" | "public";
  /** Answering sister (MT 2026-12-22): voice follows who answered,
   *  not the surface — Stella in DM speaks as Stella. */
  persona?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

async function auraAttempt(
  model: string, speaker: string, text: string,
  accountId: string, token: string, fetchImpl: typeof fetch,
): Promise<DmVoiceClip> {
  const response = await fetchImpl(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        text, speaker, encoding: "opus", container: "ogg", bit_rate: 32000,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
  if (!response.ok) {
    // Surface Cloudflare's real detail (quota/model/speaker), not just
    // the status — silent generic TTS failure is undebuggable.
    const body = await response.text().catch(() => "");
    let detail = "";
    try {
      const parsed = JSON.parse(body) as { errors?: Array<{ message?: unknown }> };
      detail = (parsed.errors ?? []).map((e) => String(e.message ?? "")).filter(Boolean).join("; ");
    } catch { detail = body; }
    detail = detail.replace(/[\u0000-\u001f`<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
    throw new Error(`cloudflare ${model} HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length < 100) throw new Error(`cloudflare ${model} returned empty audio`);
  // Trust bytes, not labels: OggS magic = Ogg container.
  const isOgg = bytes.subarray(0, 4).toString("ascii") === "OggS";
  return {
    bytes,
    contentType: isOgg ? "audio/ogg" : "audio/mpeg",
    provider: `cloudflare/${model.split("/").pop()}/${speaker}`,
  };
}

/**
 * Synthesize one voice clip on the strict-free chain. Throws when no
 * provider is configured/available — callers keep the text embed and
 * log, never fake a voice note. Adult Mode text must NEVER be passed
 * here (adult isolation: standard TTS is a non-adult provider).
 */
export async function synthesizeDmVoice(
  text: string,
  options: DmVoiceOptions = {},
): Promise<DmVoiceClip> {
  const spoken = dmVoiceText(text);
  if (!spoken) throw new Error("nothing speakable in reply");
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const accountId = (env.CLOUDFLARE_ACCOUNT_ID ?? env.STREAMWEAVER_CLOUDFLARE_ACCOUNT_ID ?? "").trim();
  const token = (env.CLOUDFLARE_API_TOKEN ?? env.STREAMWEAVER_CLOUDFLARE_API_TOKEN ?? "").trim();
  if (!/^[a-f0-9]{32}$/i.test(accountId) || !token) {
    throw new Error("cloudflare TTS not configured");
  }
  const attempts = (options.persona ? options.persona === "Stella" : options.scope === "public")
    ? [["@cf/deepgram/aura-1", "stella"], ["@cf/deepgram/aura-2-en", "luna"]] as const
    : [["@cf/deepgram/aura-2-en", "athena"], ["@cf/deepgram/aura-1", "athena"]] as const;
  const failures: string[] = [];
  for (const [model, speaker] of attempts) {
    try { return await auraAttempt(model, speaker, spoken, accountId, token, fetchImpl); }
    catch (error) { failures.push(error instanceof Error ? error.message : "unknown error"); }
  }
  throw new Error(`strict-free TTS failed: ${failures.join("; ").slice(0, 300)}`);
}
