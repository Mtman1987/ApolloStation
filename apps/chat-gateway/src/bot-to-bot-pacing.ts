/**
 * Bot-to-bot pacing (MT approved 2026-12-22; design in
 * workspace/proactivity/bot-to-bot-pacing-2026-12-22.md).
 *
 * Bots may answer each other in a public channel only inside a
 * human-seeded exchange, never faster than reading time, for a rolled
 * budget of 2, 4, or 6 bot turns, then a matching 10/15/20-minute
 * bot-to-bot cooldown. Humans always win: a human speaking during the
 * delay cancels the pending bot reply, a human addressing a bot
 * reseeds with a fresh roll, and owner/admin/streamer pause stops it.
 *
 * State is in-memory per channel on purpose: a redeploy mid-delay
 * simply ends the exchange (the safe failure — no orphan post, no
 * loop), and only a human can seed a new one.
 */

export type PacingPersona = "Athena" | "Stella";

export const PACING_FLOOR_MS = 30_000;
export const PACING_CEILING_MS = 60_000;
/** A seeded exchange with no bot turn for this long goes quiet; only
 *  a human reseed revives it, so a bot cannot start talking hours
 *  later off a stale seed. */
export const PACING_ACTIVE_WINDOW_MS = 10 * 60_000;

/** Reading-time delay: 30s + 1s per 40 characters, capped at 60s.
 *  Same message, same delay — predictable enough to test. */
export function pacingDelayMs(text: string): number {
  const chars = String(text ?? "").length;
  return Math.min(PACING_CEILING_MS,
    PACING_FLOOR_MS + Math.min(30_000, Math.ceil(chars / 40) * 1_000));
}

/** Turn budget roll: 1-in-3 each for 2, 4, or 6 turns (MT). */
export function rollTurnBudget(random: () => number = Math.random): 2 | 4 | 6 {
  const roll = Math.min(0.999_999, Math.max(0, random()));
  return roll < 1 / 3 ? 2 : roll < 2 / 3 ? 4 : 6;
}

/** Cooldown follows the roll: 2→10min, 4→15min, 6→20min. */
export function pacingCooldownMs(budget: number): number {
  return (budget <= 2 ? 10 : budget <= 4 ? 15 : 20) * 60_000;
}

export interface BotToBotTrigger {
  /** Which sister is being called to answer. */
  persona: PacingPersona;
  /** The bot message text, used as the prompt. */
  prompt: string;
  /** Set when the caller is one of our own sisters. */
  sourcePersona?: PacingPersona;
}

const NAME_RE = (name: string) =>
  new RegExp(`(^|[^A-Za-z0-9_])@?(${name})(?![A-Za-z0-9_])`, "i");

function sisterOf(username: string | undefined): PacingPersona | undefined {
  const name = (username ?? "").trim().toLowerCase();
  if (name === "athena") return "Athena";
  if (name === "stella" || name === "spmt") return "Stella";
  return undefined;
}

/**
 * Does this bot message call one of our sisters?
 *
 * - Bot messages never trigger commands: bang commands, adult/voice
 *   toggles, relays and lore events are all unreachable from here.
 *   This paced reply is the only path a bot message can take.
 * - Aliases never fire for bots (owner/admin only, MT's rule).
 * - An external bot calls a sister by name anywhere, or by replying
 *   to her message.
 * - Our own sister calls the other only by direct address — a
 *   question or vocative ("What do you think, little Stella?") — so
 *   casually mentioning her sister in an answer to a human does not
 *   start an exchange nobody asked for. The puck-pass line is a
 *   handoff inside one message, never a call.
 */
export function parseBotToBotTrigger(
  message: {
    text: string;
    username?: string | undefined;
    providerUserId?: string | undefined;
    replyTo?: {
      authorProviderUserId?: string | undefined;
      authorUsername?: string | undefined;
      authorIsBot?: boolean | undefined;
    } | undefined;
  },
  botDiscordUserId?: string,
): BotToBotTrigger | undefined {
  const text = String(message.text ?? "").trim();
  if (!text || text.startsWith("!") || text.startsWith("/")) return undefined;
  if (/^🏒\s+(Athena|Stella)\b.*\b(passes to|is tied up)\b/i.test(text)) return undefined;
  const sourcePersona = sisterOf(message.username)
    ?? (botDiscordUserId && message.providerUserId === botDiscordUserId ? "Stella" : undefined);

  // Reply to one of our messages: the reply itself is the address.
  const replyPersona = sisterOf(message.replyTo?.authorUsername)
    ?? (botDiscordUserId && message.replyTo?.authorProviderUserId === botDiscordUserId
      ? "Stella" : undefined);
  if (replyPersona && replyPersona !== sourcePersona) {
    return { persona: replyPersona, prompt: text,
      ...(sourcePersona ? { sourcePersona } : {}) };
  }

  const candidates: PacingPersona[] = sourcePersona
    ? [sourcePersona === "Athena" ? "Stella" : "Athena"]
    : ["Athena", "Stella"];
  let best: { persona: PacingPersona; index: number } | undefined;
  for (const persona of candidates) {
    const match = NAME_RE(persona).exec(text);
    if (match && (!best || match.index < best.index)) {
      best = { persona, index: match.index };
    }
  }
  if (!best && !sourcePersona) {
    // @spmt is the OS fallback and reaches Stella, as for humans.
    if (NAME_RE("spmt").test(text)) best = { persona: "Stella", index: 0 };
  }
  if (!best) return undefined;

  if (sourcePersona) {
    // Direct address only: a question to her, a vocative at the
    // start/end, or an explicit hand-over phrase.
    const other = best.persona;
    const direct = text.includes("?")
      || new RegExp(`^\\s*(?:(?:hey|yo|hi|hello)\\s+@?${other}\\b|@?${other}\\s*[,!:])`, "i").test(text)
      || new RegExp(`[,—-]\\s*@?${other}\\s*[.!…]*$`, "i").test(text)
      || new RegExp(`\\b${other}\\s*,\\s*(your turn|ready|what|tell|answer|take it|go ahead)`, "i").test(text)
      || /\byour turn\b/i.test(text);
    if (!direct) return undefined;
  }
  return { persona: best.persona, prompt: text,
    ...(sourcePersona ? { sourcePersona } : {}) };
}

/** Owner/admin/streamer pause or stop, addressed to a bot or bare. */
export function isPacingPauseCommand(text: string): boolean {
  return /^\s*(?:hey\s+|yo\s+)?@?(?:athena|stella|spmt)?\s*[,!:.-]?\s*(pause|stop)\b/i
    .test(String(text ?? "").trim());
}

export interface PacingExchange {
  seedMessageId: string;
  turnsUsed: number;
  turnBudget: 2 | 4 | 6;
  cooldownUntil: number;
  activeUntil: number;
  pending?: { sourceMessageId: string; replyAt: number };
}
