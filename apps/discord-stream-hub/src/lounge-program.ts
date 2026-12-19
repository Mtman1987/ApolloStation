import type { DshLoungeFeatureV1, DshLoungeModeV1, DshLoungeStateV1 } from "./lounge-state.js";

/** Small informational cards rotate. Games never do: Nebula owns game availability and active state. */
export type DshLoungeProgramKindV1 = "community-board" | "live-creators" | "raid-pile" | "events" | "partners" | "message-board" | "stella-chat";
export interface DshLoungeProgramSlotV1 { id: string; kind: DshLoungeProgramKindV1; title: string; durationSeconds: number; enabled: boolean; }

export const DSH_LOUNGE_DEFAULT_ROTATION: readonly DshLoungeProgramSlotV1[] = Object.freeze([
  { id: "community-board", kind: "community-board", title: "SpaceMountain Community Board", durationSeconds: 60, enabled: true },
  { id: "live-creators", kind: "live-creators", title: "Community Live Now", durationSeconds: 75, enabled: true },
  { id: "raid-pile", kind: "raid-pile", title: "Raid Pile Status", durationSeconds: 45, enabled: true },
  { id: "events", kind: "events", title: "Upcoming Community Events", durationSeconds: 60, enabled: true },
  { id: "partners", kind: "partners", title: "Community Partners", durationSeconds: 45, enabled: true },
  { id: "message-board", kind: "message-board", title: "Community Message Board", durationSeconds: 60, enabled: true },
  { id: "stella-chat", kind: "stella-chat", title: "Ask Stella", durationSeconds: 45, enabled: true },
]);

export type DshLoungeBackgroundKindV1 = "community-vod" | "community-highlights" | "event-replay" | "partner-media";
export interface DshLoungeBackgroundItemV1 {
  id: string;
  kind: DshLoungeBackgroundKindV1;
  title: string;
  mediaUrl: string;
  creator?: string;
  sourceUrl?: string;
  /** Normal playback level before Stella/TTS/game side-chain ducking. */
  volume: number;
}

export const DSH_LOUNGE_BACKGROUND_VOLUME = 0.58;
export const DSH_LOUNGE_DUCKED_VOLUME = 0.24;

export function dshLoungeBackgroundItem(input: Omit<DshLoungeBackgroundItemV1, "volume"> & { volume?: number }): DshLoungeBackgroundItemV1 {
  const mediaUrl = safeHttps(input.mediaUrl, "mediaUrl"), sourceUrl = input.sourceUrl ? safeHttps(input.sourceUrl, "sourceUrl") : undefined;
  const volume = input.volume ?? DSH_LOUNGE_BACKGROUND_VOLUME;
  if (!Number.isFinite(volume) || volume < 0 || volume > 1) throw new Error("Lounge background volume is invalid");
  return { ...input, id: clean(input.id, "id"), title: label(input.title, "title"), mediaUrl, ...(input.creator ? { creator: label(input.creator, "creator") } : {}), ...(sourceUrl ? { sourceUrl } : {}), volume };
}

export interface DshLoungeBroadcastClockV1 { schemaVersion: 1; startedAt: string; restartAt: string; targetHours: number; secondsRemaining: number; due: boolean; warning: boolean; }
export const DSH_LOUNGE_RECOMMENDED_RESTART_HOURS = 23.75;
export const DSH_LOUNGE_RESTART_WARNING_MINUTES = 15;

export function dshLoungeBroadcastClock(startedAt: string, now = new Date().toISOString(), targetHours = DSH_LOUNGE_RECOMMENDED_RESTART_HOURS): DshLoungeBroadcastClockV1 {
  const started = Date.parse(startedAt), current = Date.parse(now);
  if (!Number.isFinite(started) || !Number.isFinite(current)) throw new Error("Lounge broadcast clock timestamp is invalid");
  if (!Number.isFinite(targetHours) || targetHours < 1 || targetHours > 47.5) throw new Error("Lounge broadcast restart target must be from 1 to 47.5 hours");
  const restartMs = started + targetHours * 3_600_000, remaining = Math.max(0, Math.ceil((restartMs - current) / 1_000));
  return { schemaVersion: 1, startedAt: new Date(started).toISOString(), restartAt: new Date(restartMs).toISOString(), targetHours, secondsRemaining: remaining, due: current >= restartMs, warning: current >= restartMs - DSH_LOUNGE_RESTART_WARNING_MINUTES * 60_000 };
}

export interface DshLoungeProgramSelectionV1 { schemaVersion: 1; mode: DshLoungeModeV1; priority: "maintenance" | "raid" | "event" | "normal"; slot?: DshLoungeProgramSlotV1; feature?: DshLoungeFeatureV1; headline: string; index?: number; endsAt?: string; }

/**
 * Rotates only the compact information surface, and only slots backed by a
 * real matching feature: a slot with nothing real behind it (no event, no
 * partner, no message, ...) never shows its headline as a placeholder.
 * With no eligible slot the selection is the state's own headline (plus a
 * real feature if one exists that no slot maps to, e.g. nebula).
 * Background media and games have independent lifecycles.
 */
export class DshLoungeProgramScheduler {
  constructor(private readonly rotation: readonly DshLoungeProgramSlotV1[] = DSH_LOUNGE_DEFAULT_ROTATION) { if (!rotation.some(slot => slot.enabled)) throw new Error("Lounge rotation requires at least one enabled slot"); }
  select(state: DshLoungeStateV1, now = new Date().toISOString(), clock?: DshLoungeBroadcastClockV1): DshLoungeProgramSelectionV1 {
    const at = Date.parse(now); if (!Number.isFinite(at)) throw new Error("Lounge program time is invalid");
    if (state.mode === "maintenance" || clock?.warning) return { schemaVersion: 1, mode: "maintenance", priority: "maintenance", headline: clock?.due ? "Lounge restart due" : "Lounge maintenance soon" };
    if (state.mode === "raid-pile" || state.mode === "raid-train") return addFeature({ schemaVersion: 1, mode: state.mode, priority: "raid", headline: state.headline }, firstFeature(state, state.mode === "raid-pile" ? "creator" : undefined));
    if (state.mode === "event") return addFeature({ schemaVersion: 1, mode: "event", priority: "event", headline: state.headline }, firstFeature(state, "event"));
    const eligible = this.rotation
      .filter(slot => slot.enabled)
      .map(slot => ({ slot, feature: featureForSlot(state, slot.kind) }))
      .filter((entry): entry is { slot: DshLoungeProgramSlotV1; feature: DshLoungeFeatureV1 } => entry.feature !== undefined);
    if (!eligible.length) return addFeature({ schemaVersion: 1, mode: "lounge", priority: "normal", headline: state.headline }, firstFeature(state));
    const cycleSeconds = eligible.reduce((sum, entry) => sum + entry.slot.durationSeconds, 0), second = Math.floor(at / 1_000) % cycleSeconds;
    let cursor = 0;
    for (let index = 0; index < eligible.length; index++) {
      const { slot, feature } = eligible[index]!, end = cursor + slot.durationSeconds;
      if (second < end) {
        const remaining = end - second;
        return { schemaVersion: 1, mode: "lounge", priority: "normal", slot: { ...slot }, feature, headline: slot.title, index, endsAt: new Date(at + remaining * 1_000).toISOString() };
      }
      cursor = end;
    }
    const fallback = eligible[0]!;
    return { schemaVersion: 1, mode: "lounge", priority: "normal", slot: { ...fallback.slot }, feature: fallback.feature, headline: fallback.slot.title, index: 0 };
  }
}

export interface DshLoungeAutoSpotlightV1 { twitchLogin: string; title: string; url: string; muted: true; index: number; endsAt: string; }
export const DSH_LOUNGE_AUTO_SPOTLIGHT_SECONDS = 120;

/**
 * Main-panel idle filler: a real live creator, muted, rotating. Only
 * presence-written live features qualify (`live:<login>` id, "… is LIVE"
 * title, twitch.tv url) — shoutouts and partner check-ins share those
 * shapes and are not proof anyone is live, and the Lounge's own channel
 * is never spotlighted. The caller decides main is idle (no spotlight,
 * game, or image) and passes mainIdle; this only picks who.
 */
export function dshLoungeAutoSpotlight(state: DshLoungeStateV1, now = new Date().toISOString(), mainIdle = true): DshLoungeAutoSpotlightV1 | undefined {
  const at = Date.parse(now); if (!Number.isFinite(at)) throw new Error("Lounge program time is invalid");
  if (!mainIdle) return undefined;
  const seen = new Set<string>(), live: Array<{ twitchLogin: string; title: string; url: string }> = [];
  for (const feature of state.features) {
    if (!feature.id.startsWith("live:") || !/ is LIVE$/.test(feature.title) || !feature.url) continue;
    let login = "";
    try { const url = new URL(feature.url); if (url.protocol === "https:" && url.hostname === "twitch.tv") login = url.pathname.replace(/^\//, "").toLowerCase(); } catch { continue; }
    if (!/^[a-z0-9_]{1,25}$/.test(login) || login === "spacemountainlive" || seen.has(login)) continue;
    seen.add(login);
    live.push({ twitchLogin: login, title: feature.title, url: `https://twitch.tv/${login}` });
  }
  if (!live.length) return undefined;
  const periodMs = DSH_LOUNGE_AUTO_SPOTLIGHT_SECONDS * 1_000, index = Math.floor(at / periodMs) % live.length;
  return { ...live[index]!, muted: true, index, endsAt: new Date((Math.floor(at / periodMs) + 1) * periodMs).toISOString() };
}

function addFeature(base: DshLoungeProgramSelectionV1, feature: DshLoungeFeatureV1 | undefined): DshLoungeProgramSelectionV1 { return feature ? { ...base, feature } : base; }
function featureForSlot(state: DshLoungeStateV1, kind: DshLoungeProgramKindV1) {
  // Strict matching: a slot is backed only by its own real feature.
  // raid-pile needs the pile feature itself (a live creator is not a
  // pile), message-board takes other messages, and stella-chat has no
  // feature writer yet, so it never rotates on borrowed data.
  const match = (feature: DshLoungeFeatureV1) => {
    switch (kind) {
      case "community-board": return feature.kind === "community";
      case "live-creators": return feature.kind === "creator";
      case "raid-pile": return feature.id === "raid-pile";
      case "events": return feature.kind === "event";
      case "partners": return feature.kind === "partner";
      case "message-board": return feature.kind === "message" && feature.id !== "raid-pile";
      case "stella-chat": return false;
    }
  };
  const feature = state.features.find(match);
  return feature ? { ...feature } : undefined;
}
function firstFeature(state: DshLoungeStateV1, kind?: DshLoungeFeatureV1["kind"]) { const feature = kind ? state.features.find(item => item.kind === kind) : state.features[0]; return feature ? { ...feature } : undefined; }
function safeHttps(value: string, name: string) { const url = new URL(value); if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error(`Lounge ${name} is invalid`); return url.toString(); }
function clean(value: string, name: string) { const result = String(value ?? "").trim(); if (!/^[A-Za-z0-9._:@/-]{1,180}$/.test(result)) throw new Error(`Lounge ${name} is invalid`); return result; }
function label(value: string, name: string) { const result = String(value ?? "").trim(); if (!result || result.length > 180 || /[\r\n\0]/.test(result)) throw new Error(`Lounge ${name} is invalid`); return result; }
