// The Lost Signal — MT's wave-matching easter egg, restored from spmt-live.
//
// The game page itself is apps/spacemountain-web/assets/lost-signal.html, a
// byte-identical copy of spmt-live's public/signal/index.html (git blob
// 71ae6bcc9acfd1acc827732979c7d35df1575c77). This module carries the two
// server roads the page talks to, ported from spmt-live's
// lost-signal-transmission-bootstrap.cjs:
//   - POST /api/signal/transmission — a fresh transmission packet per run.
//   - the egg record behind /api/app-state/spacemountain-live/easter-eggs.
// The bootstrap read and wrote spmt-live's app_state_records table. Apollo
// has no app-state store; its canonical egg record is the platform event
// ecosystem.easter-egg.signal.completed.v1 — the same record the shell's
// egg-completion reconcile confirms against — so the egg record is read
// from, and written to, that event stream here. Packet generation keeps the
// bootstrap's shape exactly: proxy to Apollo StreamWeaver's internal
// transmission route with the SPMT service key when configured, and on any
// failure serve one of the four retained fallback packets below, verbatim.

export const LOST_SIGNAL_APP_ID = "spacemountain-live";
export const LOST_SIGNAL_NAMESPACE = "easter-eggs";
export const LOST_SIGNAL_APP_STATE_PATH = `/api/app-state/${LOST_SIGNAL_APP_ID}/${LOST_SIGNAL_NAMESPACE}`;
export const LOST_SIGNAL_TRANSMISSION_PATH = "/api/signal/transmission";
export const LOST_SIGNAL_EGG_EVENT_TYPE = "ecosystem.easter-egg.signal.completed.v1";
export const LOST_SIGNAL_REQUEST_COOLDOWN_MS = 12_000;

export interface LostSignalPacketV1 {
  fragments: string[];
  message: string[];
}

// The bootstrap's FALLBACK_PACKETS, verbatim.
export const LOST_SIGNAL_FALLBACK_PACKETS: LostSignalPacketV1[] = [
  {
    fragments: ["...urgent matter...", "...your vessel...", "...coverage may expire...", "...attempting final contact...", "...carrier instability increasing..."],
    message: ["Hello.", "We've been trying to reach you regarding your spacecraft's extended warranty.", "Your vessel may qualify for—"],
  },
  {
    fragments: ["...priority delivery...", "...temperature threshold exceeded...", "...recipient must respond...", "...arrival window closing...", "...contents may be compromised..."],
    message: ["Your pizza is getting cold.", "The driver cannot locate Airlock B.", "Please turn on your porch light."],
  },
  {
    fragments: ["...identity verification required...", "...account status critical...", "...authorization expiring...", "...respond immediately...", "...final notice follows..."],
    message: ["Your Galactic Rewards points expire Friday.", "Press 1 to hear these options again."],
  },
  {
    fragments: ["...classified transmission...", "...eyes only...", "...destroy after reading...", "...security phrase follows...", "...do not retransmit..."],
    message: ["The guest Wi-Fi password is guest1234.", "The G is capitalized."],
  },
];

// The bootstrap's fallbackPacket(): the retained packet rotates by win count.
export function lostSignalFallbackPacket(wins: number): LostSignalPacketV1 {
  return LOST_SIGNAL_FALLBACK_PACKETS[Math.abs(Number(wins) || 0) % LOST_SIGNAL_FALLBACK_PACKETS.length]!;
}

// The bootstrap's generatePacket(), verbatim logic: POST the run to
// StreamWeaver's internal Lost Signal route with the SPMT service key and a
// 7-second budget. Throws on any failure; the caller serves a fallback
// packet, exactly as the bootstrap's route did.
export async function generateLostSignalPacket(input: {
  wins: number;
  runSeed: string;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}): Promise<{ packet: LostSignalPacketV1; source: "ai" }> {
  const env = input.env ?? process.env;
  const base = String(env.STREAMWEAVER_INTERNAL_URL || env.STREAMWEAVER_URL || "https://apollo-node-2.hostless.app").replace(/\/$/, "");
  const key = String(env.SPMT_SYSTEM_KEY || env.SYSTEM_API_KEY || env.SPMT_API_KEY || "").trim();
  if (!key) throw new Error("SPMT/StreamWeaver service key is not configured");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7_000);
  try {
    const response = await (input.fetchImpl ?? fetch)(`${base}/api/internal/lost-signal/transmission`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-spmt-key": key },
      body: JSON.stringify({ wins: input.wins, runSeed: input.runSeed }),
      signal: controller.signal,
    });
    const payload = (await response.json().catch(() => ({}))) as { packet?: LostSignalPacketV1; error?: string };
    if (!response.ok || !payload?.packet) throw new Error(payload?.error || `StreamWeaver ${response.status}`);
    return { packet: payload.packet, source: "ai" as const };
  } finally {
    clearTimeout(timeout);
  }
}

// The bootstrap's per-account request cooldown (REQUEST_COOLDOWN_MS): one
// transmission request per account per 12 seconds; the timestamp is taken
// before generation, so a failed generation still consumes the slot, as his
// route did.
export class LostSignalTransmissionCooldown {
  private readonly recent = new Map<string, number>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  tryAcquire(userId: string): boolean {
    const at = this.now();
    const last = this.recent.get(userId) ?? 0;
    if (at - last < LOST_SIGNAL_REQUEST_COOLDOWN_MS) return false;
    this.recent.set(userId, at);
    return true;
  }
}

export interface LostSignalEggRecordV1 {
  completed: boolean;
  wins: number;
  discoveredAt?: string;
  lastWonAt?: string;
  source?: string;
}

export function isLostSignalCompletionEvent(event: Record<string, unknown>, userId: string): boolean {
  const payload = (event?.payload && typeof event.payload === "object" ? event.payload : {}) as Record<string, unknown>;
  return event?.type === LOST_SIGNAL_EGG_EVENT_TYPE
    && payload.egg === "signal"
    && payload.completed === true
    && payload.userId === userId;
}

// The Apollo counterpart of the bootstrap's readWins(): fold the account's
// signal completion events into the egg record the game page persists —
// { completed, wins, discoveredAt, lastWonAt, source } — in the same shape
// spmt-live's app-state record carried. Wins are the highest recorded win
// count; a completion without a count is one win, as the bootstrap treated
// a bare completed flag.
export function lostSignalRecordFromEvents(
  events: Array<Record<string, unknown>>,
  userId: string,
): { record: LostSignalEggRecordV1; completions: number } {
  let wins = 0;
  let completions = 0;
  let discoveredAt: string | undefined;
  let lastWonAt: string | undefined;
  let source: string | undefined;
  for (const event of events) {
    if (!isLostSignalCompletionEvent(event, userId)) continue;
    completions += 1;
    const payload = event.payload as Record<string, unknown>;
    const counted = Number(payload.wins);
    wins = Math.max(wins, Number.isInteger(counted) && counted >= 1 ? counted : 1);
    if (typeof payload.discoveredAt === "string" && payload.discoveredAt) {
      discoveredAt = discoveredAt === undefined || payload.discoveredAt < discoveredAt ? payload.discoveredAt : discoveredAt;
    }
    if (typeof payload.lastWonAt === "string" && payload.lastWonAt) {
      lastWonAt = lastWonAt === undefined || payload.lastWonAt > lastWonAt ? payload.lastWonAt : lastWonAt;
    }
    if (typeof payload.source === "string" && payload.source) source = payload.source;
  }
  return {
    record: {
      completed: completions > 0,
      wins,
      ...(discoveredAt ? { discoveredAt } : {}),
      ...(lastWonAt ? { lastWonAt } : {}),
      ...(source ? { source } : {}),
    },
    completions,
  };
}

// The game page's win write, validated: only a completed signal record with
// a positive integer win count is recorded. Anything else on this road is
// refused rather than stored, because this endpoint is the egg's record.
export function parseLostSignalWinWrite(body: unknown): {
  wins: number;
  discoveredAt?: string;
  lastWonAt?: string;
  source?: string;
} | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const data = (body as Record<string, unknown>).data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const eggs = (data as Record<string, unknown>).eggs;
  if (!eggs || typeof eggs !== "object" || Array.isArray(eggs)) return undefined;
  const signal = (eggs as Record<string, unknown>).signal;
  if (!signal || typeof signal !== "object" || Array.isArray(signal)) return undefined;
  const record = signal as Record<string, unknown>;
  if (record.completed !== true) return undefined;
  const wins = Number(record.wins);
  if (!Number.isInteger(wins) || wins < 1 || wins > 999) return undefined;
  return {
    wins,
    ...(typeof record.discoveredAt === "string" && record.discoveredAt ? { discoveredAt: record.discoveredAt } : {}),
    ...(typeof record.lastWonAt === "string" && record.lastWonAt ? { lastWonAt: record.lastWonAt } : {}),
    ...(typeof record.source === "string" && record.source ? { source: record.source } : {}),
  };
}
