import { DatabaseSync } from "node:sqlite";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Lounge money events (Wave 2D): #10 commercial breaks, #11 bits/Cheer/
 * EventSub, #12 StreamElements tips. (#20 multistream is Restream-side;
 * see docs/lounge-multistream-restream.md — zero node cost.)
 *
 * Min-max: Twitch, Restream and StreamElements servers do the heavy work.
 * This module only holds small state (recent event cards, a bits tally,
 * break schedule) and renders cards in the existing Lounge overlay, which
 * Restream's browser source already carries.
 *
 * LIVE-stream protection: every lane is gated OFF by default.
 * - EventSub webhook verifies Twitch HMAC signatures with the existing
 *   TWITCH_EVENTSUB_SECRET, but stays 503 until LOUNGE_EVENTSUB_ENABLED=1
 *   (MT flips it after creating subscriptions with his OAuth/scopes).
 * - Commercial breaks never fire until LOUNGE_ADS_ENABLED=1 AND a channel
 *   token carrying the `channel:manage:ads` scope is present. No ad is
 *   triggered by tests or by the test-card ingress.
 * - StreamElements tip polling stays off until MT connects his account
 *   (LOUNGE_STREAMELEMENTS_ENABLED=1 + his token/channel id).
 * Test cards (Discord-shaped payloads, shared command credential) exercise
 * the exact card/Stella-reaction path without touching Twitch ads.
 *
 * Public webhook URL (Node 2 ingress proxies /api/discord-stream-hub/* to
 * the DSH lounge service on Node 1, same lane as lounge state/media):
 *   https://apollo-node-2.hostless.app/api/discord-stream-hub/lounge/eventsub
 */

export type LoungeMoneyEventKindV1 =
  | "cheer" | "subscribe" | "gift-sub" | "follow" | "raid"
  | "tip" | "ad-break" | "stream-online" | "stream-offline" | "test";

export interface LoungeMoneyEventCardV1 {
  id: string;
  kind: LoungeMoneyEventKindV1;
  source: "eventsub" | "streamelements" | "discord-test" | "scheduler";
  title: string;
  detail: string;
  actor?: string;
  amount?: number;
  currency?: string;
  at: string;
  expiresAt: string;
  test: boolean;
}

export interface LoungeMoneyStateV1 {
  schemaVersion: 1;
  tenantId: string;
  updatedAt: string;
  gates: {
    eventSub: { enabled: boolean; secretConfigured: boolean; webhookPath: string };
    ads: { enabled: boolean; channelTokenConfigured: boolean; requiredScope: "channel:manage:ads"; intervalMinutes: number; lengthSeconds: number };
    streamElements: { enabled: boolean; tokenConfigured: boolean; channelConfigured: boolean };
  };
  /** Most recent card still inside its display window, else null. */
  current: LoungeMoneyEventCardV1 | null;
  recent: LoungeMoneyEventCardV1[];
  bitsLeaderboard: Array<{ actor: string; bits: number }>;
  break: { active: boolean; startedAt: string | null; endsAt: string | null; nextScheduledAt: string | null; test: boolean };
}

export interface LoungeMoneyFetchResponse { ok: boolean; status: number; json(): Promise<unknown> }
export type LoungeMoneyFetch = (url: string, init?: Record<string, unknown>) => Promise<LoungeMoneyFetchResponse>;

export interface DshLoungeMoneyEventsOptions {
  databasePath?: string;
  now?: () => string;
  eventSubSecret?: string;
  eventSubEnabled?: boolean;
  adsEnabled?: boolean;
  adsIntervalMinutes?: number;
  adsLengthSeconds?: number;
  /** Channel (broadcaster) OAuth token; must carry channel:manage:ads. */
  channelToken?: string;
  twitchClientId?: string;
  broadcasterId?: string;
  streamElementsEnabled?: boolean;
  streamElementsToken?: string;
  streamElementsChannelId?: string;
  commandCredential?: string;
  fetchImpl?: LoungeMoneyFetch;
  /** Stella reaction hook: fired for every accepted card (incl. tests). */
  onEvent?: (tenantId: string, card: LoungeMoneyEventCardV1) => void;
  /** Disable background timers (tests). Timers also never start gated-off. */
  timers?: boolean;
}

const SANDBOX_TENANT = "spacemountainlive";
const CARD_TTL_MS = 45_000;
const RECENT_MAX = 20;
const SEEN_MAX = 200;
const WEBHOOK_PATH = "/api/discord-stream-hub/lounge/eventsub";

interface StoredMoney {
  recent: LoungeMoneyEventCardV1[];
  bits: Record<string, number>;
  seenIds: string[];
  breakStartedAt: string | null;
  breakEndsAt: string | null;
  breakTest: boolean;
  lastAdAt: string | null;
  updatedAt: string;
}

function emptyStored(now: string): StoredMoney {
  return { recent: [], bits: {}, seenIds: [], breakStartedAt: null, breakEndsAt: null, breakTest: false, lastAdAt: null, updatedAt: now };
}

/** Twitch EventSub HMAC: sha256= HMAC(secret, messageId + timestamp + rawBody). */
export function verifyEventSubSignature(secret: string, messageId: string, timestamp: string, rawBody: string, signature: string): boolean {
  if (!secret || !messageId || !timestamp || !signature.startsWith("sha256=")) return false;
  const expected = "sha256=" + createHmac("sha256", secret).update(messageId + timestamp + rawBody).digest("hex");
  const given = Buffer.from(signature);
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** Normalize a Twitch EventSub notification into a Lounge card (or null). */
export function normalizeEventSubCard(subscriptionType: string, event: Record<string, unknown>, now: string): LoungeMoneyEventCardV1 | null {
  const actor = str(event.user_name) || str(event.from_broadcaster_user_name) || undefined;
  const base = { id: randomUUID(), source: "eventsub" as const, at: now, expiresAt: plus(now, CARD_TTL_MS), test: false, ...(actor ? { actor } : {}) };
  switch (subscriptionType) {
    case "channel.cheer": {
      const bits = num(event.bits);
      const who = event.is_anonymous === true ? "Anonymous" : actor ?? "Someone";
      return { ...base, kind: "cheer", actor: who, amount: bits, title: `${who} cheered ${bits} bits!`, detail: str(event.message).slice(0, 200) || "Thank you for the bits!" };
    }
    case "channel.subscribe":
      return { ...base, kind: "subscribe", title: `${actor ?? "Someone"} subscribed!`, detail: `Tier ${str(event.tier) || "1000"}${event.is_gift === true ? " (gifted)" : ""} — welcome to the Lounge crew.` };
    case "channel.subscription.gift": {
      const total = num(event.total) || 1;
      const who = event.is_anonymous === true ? "Anonymous" : actor ?? "Someone";
      return { ...base, kind: "gift-sub", actor: who, amount: total, title: `${who} gifted ${total} sub${total === 1 ? "" : "s"}!`, detail: "Gift subs keep the Lounge lit — thank you!" };
    }
    case "channel.subscription.message":
      return { ...base, kind: "subscribe", title: `${actor ?? "Someone"} resubscribed!`, detail: str((event.message as Record<string, unknown> | undefined)?.text).slice(0, 200) || `${num(event.cumulative_months)} months strong.` };
    case "channel.follow":
      return { ...base, kind: "follow", title: `${actor ?? "Someone"} followed!`, detail: "Welcome to SpaceMountainLive." };
    case "channel.raid": {
      const viewers = num(event.viewers);
      return { ...base, kind: "raid", amount: viewers, title: `${actor ?? "A creator"} raided with ${viewers} viewers!`, detail: "Raid Pile energy — welcome in, everybody!" };
    }
    case "channel.ad_break.begin": {
      const seconds = num(event.duration_seconds) || 60;
      return { ...base, kind: "ad-break", amount: seconds, title: "Commercial break", detail: `Back in ${seconds}s — ads keep the Lounge free.`, expiresAt: plus(now, seconds * 1000) };
    }
    case "stream.online":
      return { ...base, kind: "stream-online", title: "SpaceMountainLive is live!", detail: str(event.type) || "The Lounge is open." };
    case "stream.offline":
      return { ...base, kind: "stream-offline", title: "Stream offline", detail: "The Lounge will be right back." };
    default:
      return null;
  }
}

/** Normalize one StreamElements tip record into a Lounge card (or null). */
export function normalizeStreamElementsTip(tip: Record<string, unknown>, now: string): LoungeMoneyEventCardV1 | null {
  const donation = (tip.donation ?? tip) as Record<string, unknown>;
  const amount = num(donation.amount);
  if (!(amount > 0)) return null;
  const actor = str(donation.username) || str(tip.username) || "Anonymous";
  const currency = str(donation.currency) || "USD";
  return {
    id: randomUUID(), kind: "tip", source: "streamelements", actor, amount, currency,
    title: `${actor} tipped ${amount} ${currency}!`,
    detail: str(donation.message).slice(0, 200) || "Thank you for supporting the Lounge!",
    at: now, expiresAt: plus(now, CARD_TTL_MS), test: false,
  };
}

/** Discord-shaped test command: `!testevent cheer 500`, `!testevent tip 5`, `!testevent break`, `!bitsleader`. */
export function parseMoneyTestCommand(text: string): { action: string; amount: number } | null {
  const match = /^!(testevent|bitsleader)\b\s*(.*)$/i.exec(String(text ?? "").trim());
  if (!match) return null;
  if (match[1]!.toLowerCase() === "bitsleader") return { action: "bitsleader", amount: 0 };
  const [rawAction = "", rawAmount = ""] = (match[2] ?? "").trim().split(/\s+/);
  const action = rawAction.toLowerCase();
  if (!["cheer", "subscribe", "gift", "follow", "raid", "tip", "break"].includes(action)) return null;
  const amount = Number(rawAmount);
  return { action, amount: Number.isFinite(amount) && amount > 0 ? amount : 0 };
}

export class DshLoungeMoneyEvents {
  private readonly db: DatabaseSync | null;
  private readonly memory = new Map<string, StoredMoney>();
  private readonly now: () => string;
  private readonly eventSubSecret: string;
  private readonly eventSubEnabled: boolean;
  private readonly adsEnabled: boolean;
  private readonly adsIntervalMinutes: number;
  private readonly adsLengthSeconds: number;
  private readonly channelToken: string;
  private readonly twitchClientId: string;
  private readonly broadcasterId: string;
  private readonly seEnabled: boolean;
  private readonly seToken: string;
  private readonly seChannelId: string;
  private readonly commandCredential: string;
  private readonly fetchImpl: LoungeMoneyFetch;
  private readonly onEvent?: DshLoungeMoneyEventsOptions["onEvent"];
  private readonly timers: Array<ReturnType<typeof setInterval>> = [];

  constructor(options: DshLoungeMoneyEventsOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.eventSubSecret = (options.eventSubSecret ?? process.env.TWITCH_EVENTSUB_SECRET ?? "").trim();
    this.eventSubEnabled = options.eventSubEnabled ?? process.env.LOUNGE_EVENTSUB_ENABLED === "1";
    this.adsEnabled = options.adsEnabled ?? process.env.LOUNGE_ADS_ENABLED === "1";
    this.adsIntervalMinutes = clamp(options.adsIntervalMinutes ?? envInt("LOUNGE_ADS_INTERVAL_MINUTES", 30), 5, 240);
    this.adsLengthSeconds = clamp(options.adsLengthSeconds ?? envInt("LOUNGE_ADS_LENGTH_SECONDS", 90), 30, 180);
    this.channelToken = (options.channelToken ?? process.env.TWITCH_ACCESS_TOKEN ?? "").trim();
    this.twitchClientId = (options.twitchClientId ?? process.env.TWITCH_CLIENT_ID ?? "").trim();
    this.broadcasterId = (options.broadcasterId ?? process.env.LOUNGE_TWITCH_BROADCASTER_ID ?? "").trim();
    this.seEnabled = options.streamElementsEnabled ?? process.env.LOUNGE_STREAMELEMENTS_ENABLED === "1";
    this.seToken = (options.streamElementsToken ?? process.env.STREAMELEMENTS_TOKEN ?? "").trim();
    this.seChannelId = (options.streamElementsChannelId ?? process.env.STREAMELEMENTS_CHANNEL_ID ?? "").trim();
    this.commandCredential = (options.commandCredential
      ?? process.env.LOUNGE_COMMAND_CREDENTIAL
      ?? process.env.DSH_SERVICE_SECRET
      ?? process.env.DSH_WORKER_CREDENTIAL
      ?? "").trim();
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init as RequestInit) as Promise<LoungeMoneyFetchResponse>);
    this.onEvent = options.onEvent;
    if (options.databasePath) {
      this.db = new DatabaseSync(options.databasePath, { timeout: 5_000 });
      this.db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS dsh_lounge_money_events(tenant_id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;");
    } else {
      this.db = null;
    }
    // Background work starts only when its lane is fully gated ON.
    if (options.timers !== false) {
      if (this.adsReady) this.timers.push(unref(setInterval(() => { void this.runAdsScheduler().catch(() => undefined); }, 60_000)));
      if (this.seReady) this.timers.push(unref(setInterval(() => { void this.pollStreamElementsTips().catch(() => undefined); }, 60_000)));
    }
  }

  close() { for (const timer of this.timers) clearInterval(timer); this.db?.close(); }

  get eventSubReady() { return this.eventSubEnabled && this.eventSubSecret.length >= 10; }
  get adsReady() { return this.adsEnabled && this.channelToken.length > 0 && this.twitchClientId.length > 0 && this.broadcasterId.length > 0; }
  get seReady() { return this.seEnabled && this.seToken.length > 0 && this.seChannelId.length > 0; }
  get commandIngressConfigured() { return this.commandCredential.length >= 16; }

  view(tenantIdRaw: string): LoungeMoneyStateV1 {
    const tenantId = cleanTenant(tenantIdRaw);
    const stored = this.load(tenantId);
    const at = Date.parse(this.now());
    const current = stored.recent.find(card => Date.parse(card.expiresAt) > at) ?? null;
    const breakActive = Boolean(stored.breakEndsAt && Date.parse(stored.breakEndsAt) > at);
    return {
      schemaVersion: 1,
      tenantId,
      updatedAt: stored.updatedAt,
      gates: {
        eventSub: { enabled: this.eventSubEnabled, secretConfigured: this.eventSubSecret.length >= 10, webhookPath: WEBHOOK_PATH },
        ads: { enabled: this.adsEnabled, channelTokenConfigured: this.channelToken.length > 0, requiredScope: "channel:manage:ads", intervalMinutes: this.adsIntervalMinutes, lengthSeconds: this.adsLengthSeconds },
        streamElements: { enabled: this.seEnabled, tokenConfigured: this.seToken.length > 0, channelConfigured: this.seChannelId.length > 0 },
      },
      current,
      recent: stored.recent.slice(0, 5),
      bitsLeaderboard: Object.entries(stored.bits).map(([actor, bits]) => ({ actor, bits })).sort((a, b) => b.bits - a.bits).slice(0, 10),
      break: {
        active: breakActive,
        startedAt: breakActive ? stored.breakStartedAt : null,
        endsAt: breakActive ? stored.breakEndsAt : null,
        nextScheduledAt: this.adsReady && stored.lastAdAt ? plus(stored.lastAdAt, this.adsIntervalMinutes * 60_000) : null,
        test: breakActive && stored.breakTest,
      },
    };
  }

  /** Accept a card: dedupe, tally bits, set break state, fire Stella hook. */
  acceptCard(tenantIdRaw: string, card: LoungeMoneyEventCardV1, dedupeId?: string): { accepted: boolean; duplicate: boolean; state: LoungeMoneyStateV1 } {
    const tenantId = cleanTenant(tenantIdRaw);
    const stored = this.load(tenantId);
    if (dedupeId) {
      if (stored.seenIds.includes(dedupeId)) return { accepted: false, duplicate: true, state: this.view(tenantId) };
      stored.seenIds = [...stored.seenIds, dedupeId].slice(-SEEN_MAX);
    }
    stored.recent = [card, ...stored.recent].slice(0, RECENT_MAX);
    if (card.kind === "cheer" && card.actor && card.amount) {
      stored.bits[card.actor] = (stored.bits[card.actor] ?? 0) + card.amount;
    }
    if (card.kind === "ad-break") {
      stored.breakStartedAt = card.at;
      stored.breakEndsAt = card.expiresAt;
      stored.breakTest = card.test;
      if (!card.test) stored.lastAdAt = card.at;
    }
    this.save(tenantId, stored);
    try { this.onEvent?.(tenantId, card); } catch { /* Stella hook never blocks money events */ }
    return { accepted: true, duplicate: false, state: this.view(tenantId) };
  }

  /**
   * Commercial-break scheduler tick. Hard-gated: does nothing (and never
   * calls Twitch) unless ads are enabled AND a channel token with the ads
   * scope is configured. Twitch/Restream carry the ad itself.
   */
  async runAdsScheduler(tenantIdRaw = SANDBOX_TENANT): Promise<{ fired: boolean; reason: string }> {
    if (!this.adsEnabled) return { fired: false, reason: "ads_gated_off" };
    if (!this.adsReady) return { fired: false, reason: "channel_token_or_broadcaster_missing" };
    const tenantId = cleanTenant(tenantIdRaw);
    const stored = this.load(tenantId);
    const at = Date.parse(this.now());
    if (stored.breakEndsAt && Date.parse(stored.breakEndsAt) > at) return { fired: false, reason: "break_active" };
    if (stored.lastAdAt && at - Date.parse(stored.lastAdAt) < this.adsIntervalMinutes * 60_000) return { fired: false, reason: "interval_not_due" };
    const res = await this.fetchImpl("https://api.twitch.tv/helix/channels/commercial", {
      method: "POST",
      headers: { authorization: `Bearer ${this.channelToken}`, "client-id": this.twitchClientId, "content-type": "application/json" },
      body: JSON.stringify({ broadcaster_id: this.broadcasterId, length: this.adsLengthSeconds }),
    });
    if (!res.ok) return { fired: false, reason: `twitch_http_${res.status}` };
    const now = this.now();
    this.acceptCard(tenantId, {
      id: randomUUID(), kind: "ad-break", source: "scheduler", amount: this.adsLengthSeconds,
      title: "Commercial break", detail: `Back in ${this.adsLengthSeconds}s — ads keep the Lounge free.`,
      at: now, expiresAt: plus(now, this.adsLengthSeconds * 1000), test: false,
    });
    return { fired: true, reason: "commercial_started" };
  }

  /**
   * StreamElements tip poll. Their server holds the tips; we read the
   * recent list once a minute (only when MT has connected his account)
   * and card anything not seen before. First poll seeds without cards so
   * old tips never replay on screen.
   */
  async pollStreamElementsTips(tenantIdRaw = SANDBOX_TENANT): Promise<{ polled: boolean; newTips: number; reason: string }> {
    if (!this.seEnabled) return { polled: false, newTips: 0, reason: "streamelements_gated_off" };
    if (!this.seReady) return { polled: false, newTips: 0, reason: "token_or_channel_missing" };
    const tenantId = cleanTenant(tenantIdRaw);
    const res = await this.fetchImpl(`https://api.streamelements.com/kappa/v2/tips/${encodeURIComponent(this.seChannelId)}?limit=10`, {
      headers: { authorization: `Bearer ${this.seToken}`, accept: "application/json" },
    });
    if (!res.ok) return { polled: false, newTips: 0, reason: `streamelements_http_${res.status}` };
    const body = await res.json() as { docs?: Array<Record<string, unknown>> };
    const docs = Array.isArray(body.docs) ? body.docs : [];
    const stored = this.load(tenantId);
    const seeding = !stored.seenIds.some(id => id.startsWith("se-tip:"));
    let newTips = 0;
    for (const tip of docs) {
      const tipId = `se-tip:${str(tip._id) || str(tip.id)}`;
      if (tipId === "se-tip:" || stored.seenIds.includes(tipId)) continue;
      if (seeding) {
        const fresh = this.load(tenantId);
        fresh.seenIds = [...fresh.seenIds, tipId].slice(-SEEN_MAX);
        this.save(tenantId, fresh);
        continue;
      }
      const card = normalizeStreamElementsTip(tip, this.now());
      if (card && this.acceptCard(tenantId, card, tipId).accepted) newTips += 1;
    }
    return { polled: true, newTips, reason: seeding ? "seeded" : "ok" };
  }

  /** Discord-side test command (no Twitch/ad side effects, ever). */
  handleTestCommand(tenantIdRaw: string, actor: string, text: string): { handled: boolean; ok: boolean; reply: string | null; state: LoungeMoneyStateV1 } {
    const tenantId = cleanTenant(tenantIdRaw);
    const parsed = parseMoneyTestCommand(text);
    if (!parsed) return { handled: false, ok: false, reply: null, state: this.view(tenantId) };
    const who = String(actor || "tester").slice(0, 80);
    if (parsed.action === "bitsleader") {
      const leaders = this.view(tenantId).bitsLeaderboard.slice(0, 5).map((row, i) => `${i + 1}. ${row.actor} ${row.bits}`).join(" · ");
      return { handled: true, ok: true, reply: leaders ? `Bits leaders: ${leaders}` : "No cheers tallied yet — bits leader board is empty.", state: this.view(tenantId) };
    }
    const now = this.now();
    const amount = parsed.amount || (parsed.action === "cheer" ? 100 : parsed.action === "raid" ? 25 : parsed.action === "tip" ? 5 : parsed.action === "break" ? 30 : 1);
    const titles: Record<string, [LoungeMoneyEventKindV1, string, string]> = {
      cheer: ["cheer", `${who} cheered ${amount} bits!`, "Test card — no bits were harmed."],
      subscribe: ["subscribe", `${who} subscribed!`, "Test card."],
      gift: ["gift-sub", `${who} gifted ${amount} subs!`, "Test card."],
      follow: ["follow", `${who} followed!`, "Test card."],
      raid: ["raid", `${who} raided with ${amount} viewers!`, "Test card."],
      tip: ["tip", `${who} tipped ${amount} USD!`, "Test card — StreamElements not connected yet."],
      break: ["ad-break", "Commercial break (test)", `Break card preview for ${amount}s — no live ad triggered.`],
    };
    const [kind, title, detail] = titles[parsed.action]!;
    const card: LoungeMoneyEventCardV1 = {
      id: randomUUID(), kind, source: "discord-test", actor: who, amount,
      ...(parsed.action === "tip" ? { currency: "USD" } : {}),
      title, detail, at: now,
      expiresAt: plus(now, kind === "ad-break" ? amount * 1000 : CARD_TTL_MS),
      test: true,
    };
    const result = this.acceptCard(tenantId, card);
    return { handled: true, ok: true, reply: `Lounge test card on screen: ${title}`, state: result.state };
  }

  async handleHttp(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname;
    const isEventSub = path === WEBHOOK_PATH || path === "/apps/discord-stream-hub/api/lounge/eventsub";
    const isMoney = path === "/api/discord-stream-hub/lounge/money" || path === "/apps/discord-stream-hub/api/lounge/money";
    const isTest = path === "/api/discord-stream-hub/lounge/money/test" || path === "/apps/discord-stream-hub/api/lounge/money/test";
    if (!isEventSub && !isMoney && !isTest) return false;
    try {
      if (isMoney) {
        if (request.method !== "GET") { sendJson(response, 405, { error: "method_not_allowed" }); return true; }
        sendJson(response, 200, { money: this.view(url.searchParams.get("tenant") ?? SANDBOX_TENANT) });
        return true;
      }
      if (request.method !== "POST") { sendJson(response, 405, { error: "method_not_allowed" }); return true; }
      const raw = await readRawBody(request);
      if (isTest) return this.handleTestHttp(request, response, raw);
      return this.handleEventSubHttp(request, response, raw);
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message.slice(0, 200) : "bad_request" });
      return true;
    }
  }

  private handleTestHttp(request: IncomingMessage, response: ServerResponse, raw: string): boolean {
    if (!this.commandIngressConfigured) {
      sendJson(response, 503, { error: "command_ingress_unconfigured", detail: "Set LOUNGE_COMMAND_CREDENTIAL (or DSH_SERVICE_SECRET) to enable Discord test cards." });
      return true;
    }
    if (!bearerMatches(request.headers.authorization, this.commandCredential)) {
      sendJson(response, 401, { error: "unauthorized" });
      return true;
    }
    const body = parseJsonObject(raw);
    // Discord-shaped payload or plain {text, actor} — same ingress pattern
    // as the media lanes, so the Discord adapter plugs in unchanged.
    const payload = (body.payload ?? {}) as Record<string, unknown>;
    const author = (payload.author ?? payload.user ?? {}) as Record<string, unknown>;
    const text = String(body.text ?? payload.content ?? payload.text ?? "").trim();
    const actor = String(body.actor ?? author.global_name ?? author.username ?? author.id ?? "tester");
    const tenantId = typeof body.tenantId === "string" ? body.tenantId : SANDBOX_TENANT;
    const result = this.handleTestCommand(tenantId, actor, text);
    sendJson(response, result.handled ? 200 : 400, result.handled ? result : { error: "unknown_money_test_command", usage: "!testevent cheer|subscribe|gift|follow|raid|tip|break [amount] · !bitsleader" });
    return true;
  }

  private handleEventSubHttp(request: IncomingMessage, response: ServerResponse, raw: string): boolean {
    if (!this.eventSubEnabled) {
      sendJson(response, 503, { error: "eventsub_gated_off", detail: "EventSub lane is off until MT enables LOUNGE_EVENTSUB_ENABLED after OAuth/scopes." });
      return true;
    }
    if (this.eventSubSecret.length < 10) {
      sendJson(response, 503, { error: "eventsub_secret_unconfigured", detail: "TWITCH_EVENTSUB_SECRET is missing or too short (Twitch requires 10-100 chars)." });
      return true;
    }
    const messageId = header(request, "twitch-eventsub-message-id");
    const timestamp = header(request, "twitch-eventsub-message-timestamp");
    const signature = header(request, "twitch-eventsub-message-signature");
    const messageType = header(request, "twitch-eventsub-message-type");
    const ageMs = Date.now() - Date.parse(timestamp);
    if (!Number.isFinite(ageMs) || ageMs > 10 * 60_000 || ageMs < -60_000) {
      sendJson(response, 403, { error: "stale_eventsub_message" });
      return true;
    }
    if (!verifyEventSubSignature(this.eventSubSecret, messageId, timestamp, raw, signature)) {
      sendJson(response, 403, { error: "bad_eventsub_signature" });
      return true;
    }
    const body = parseJsonObject(raw);
    if (messageType === "webhook_callback_verification") {
      const challenge = String(body.challenge ?? "");
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      response.end(challenge);
      return true;
    }
    if (messageType === "revocation") {
      sendJson(response, 200, { ok: true, revoked: true });
      return true;
    }
    if (messageType !== "notification") {
      sendJson(response, 400, { error: "unknown_eventsub_message_type" });
      return true;
    }
    const subscription = (body.subscription ?? {}) as Record<string, unknown>;
    const event = (body.event ?? {}) as Record<string, unknown>;
    const card = normalizeEventSubCard(str(subscription.type), event, this.now());
    if (!card) { sendJson(response, 200, { ok: true, ignored: str(subscription.type) }); return true; }
    const result = this.acceptCard(SANDBOX_TENANT, card, `eventsub:${messageId}`);
    sendJson(response, 200, { ok: true, accepted: result.accepted, duplicate: result.duplicate, kind: card.kind });
    return true;
  }

  private load(tenantId: string): StoredMoney {
    if (this.db) {
      const row = this.db.prepare("SELECT body FROM dsh_lounge_money_events WHERE tenant_id=?").get(tenantId) as { body: string } | undefined;
      if (row) { try { return sanitize(JSON.parse(row.body), this.now()); } catch { /* fall through */ } }
      return emptyStored(this.now());
    }
    return this.memory.get(tenantId) ?? emptyStored(this.now());
  }

  private save(tenantId: string, stored: StoredMoney) {
    stored.updatedAt = this.now();
    if (this.db) {
      this.db.prepare("INSERT INTO dsh_lounge_money_events(tenant_id,body) VALUES(?,?) ON CONFLICT(tenant_id) DO UPDATE SET body=excluded.body")
        .run(tenantId, JSON.stringify(stored));
    } else {
      this.memory.set(tenantId, stored);
    }
  }
}

function sanitize(value: unknown, now: string): StoredMoney {
  const raw = (value ?? {}) as Partial<StoredMoney>;
  return {
    recent: Array.isArray(raw.recent) ? raw.recent.filter(c => c && typeof c.title === "string").slice(0, RECENT_MAX) : [],
    bits: raw.bits && typeof raw.bits === "object" ? Object.fromEntries(Object.entries(raw.bits).filter(([, v]) => Number.isFinite(v)).slice(0, 200)) : {},
    seenIds: Array.isArray(raw.seenIds) ? raw.seenIds.filter(id => typeof id === "string").slice(-SEEN_MAX) : [],
    breakStartedAt: typeof raw.breakStartedAt === "string" ? raw.breakStartedAt : null,
    breakEndsAt: typeof raw.breakEndsAt === "string" ? raw.breakEndsAt : null,
    breakTest: raw.breakTest === true,
    lastAdAt: typeof raw.lastAdAt === "string" ? raw.lastAdAt : null,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : now,
  };
}

function cleanTenant(value: string | undefined | null): string {
  const tenant = String(value ?? SANDBOX_TENANT).trim();
  if (!/^[A-Za-z0-9._:@/-]{1,200}$/.test(tenant)) throw new Error("A valid tenant is required");
  return tenant;
}
function str(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }
function num(value: unknown): number { const n = Number(value); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; }
function plus(iso: string, ms: number): string { return new Date(Date.parse(iso) + ms).toISOString(); }
function clamp(value: number, min: number, max: number): number { return Math.max(min, Math.min(max, Math.floor(value) || min)); }
function envInt(name: string, fallback: number): number { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback; }
function unref(timer: ReturnType<typeof setInterval>) { timer.unref?.(); return timer; }
function header(request: IncomingMessage, name: string): string { const v = request.headers[name]; return Array.isArray(v) ? v[0] ?? "" : v ?? ""; }
function bearerMatches(headerValue: string | undefined, credential: string): boolean {
  const given = Buffer.from(String(headerValue ?? "").replace(/^Bearer\s+/i, ""));
  const expected = Buffer.from(credential);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
function parseJsonObject(raw: string): Record<string, unknown> {
  const parsed = JSON.parse(raw || "{}") as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Request body must be a JSON object");
  return parsed as Record<string, unknown>;
}
async function readRawBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > 65_536) throw new Error("Request body is too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
function sendJson(response: ServerResponse, status: number, body: unknown) {
  const bytes = Buffer.from(JSON.stringify(body));
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(bytes);
}
