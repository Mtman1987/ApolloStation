import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createGunzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SpmtClient } from "@spmt/sdk";
import { resolveProviderIdentity } from "@spmt/sdk/provider-identity";
import {
  applyGifToEmbed, archiveDmGalleryItem, attachControls, buildPersonaEmbed, buildControlField, chunkEmbedText,
  decideVidRoute, dmGalleryUrl, enqueueLocalGpuJob, generateAgnesVideo, agnesConfigured, AgnesVideoError,
  generateDmImage, generateWanMimic, generateWanVideo,
  localGpuWorkerUrl, localWorkerOnline, parseGifCommand, parseImgCommand, parseLocalCommand, parseMimicCommand, parseVidCommand,
  serverGifDimensions, serverGifEffectForPrompt, serverGifFilter, serverGifMapInputs, serverGifProviderLabel,
  SERVER_GIF_SECONDS,
  privateWanSpace, wanQuotaNote, WanVideoError,
  synthesizeDmVoice, deleteDiscordMessage, patchEmbedMessage,
  devStoreRotationPersistence, discordRest, dmFooterLabel, DmLaneRotation,
  DmLaneUnavailableError, loadPrivateDmDevStore, resolveShownGif,
  discordEmbedStateKey, mergeGalleryInto, normalizePrivateDmState, parseDmChainConfigJson,
  privateDmControlBaseUrl, resolveDmLaneConfig,
  resolvePrivateDmControlSecret, routeDmIntentWithClassifier, sanitizeHordeReason, savePrivateDmState,
  type DevStoreLike, type DiscordEmbedScope, type DmChainConfig, type DmHordeQueueInfo, type DmIntentClassifier, type DmIntentRoute,
  type DmLaneExecutors, type PrivateDmState, type DmVoiceClip, type WanMediaInput,
  decideSister, isSisterName, markSisterBusy, puckPassText, sisterInstructions, SISTER_PERSONA_ID, type SisterDecision, type SisterName,
} from "@spmt/streamweaver";
import type { ChatProviderSenderV1, ProviderChatEnvelopeV1 } from "./index.js";
import {
  isPacingPauseCommand, pacingCooldownMs, pacingDelayMs, parseBotToBotTrigger,
  rollTurnBudget, PACING_ACTIVE_WINDOW_MS, type PacingExchange,
} from "./bot-to-bot-pacing.js";

type DmMessage = ProviderChatEnvelopeV1;
type IdentityResolver = typeof resolveProviderIdentity;
type AssistantClient = Pick<SpmtClient, "invokeCommunityAssistant" | "getExecutionJob">;

// MT's DM channel with the bot (not a secret; same default the dev-store
// client carries). DEV_STORE_CHANNEL_ID overrides when provisioned.
const MT_DM_CHANNEL_ID = "1416041303707353119";
// MT's Discord user id (not a secret; same default the dev-store client
// and spmt-service owner resolution carry). DEV_STORE_DISCORD_USER_ID
// overrides when provisioned.
const MT_DISCORD_USER_ID = "767875979561009173";
const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = MAX_VIDEO_BYTES; // streamed to a temp file, never buffered in heap
/**
 * Discord's default per-file upload limit is 20 MiB for users, bots,
 * webhooks and interaction responses (docs.discord.com/developers/
 * reference, Uploading Files; raised from 10 MiB in the Sep 2026
 * changelog). Our old 8 MiB cap was the pre-2023 limit and rejected
 * every rung of MT's clip (480px rung = 19,937,427 bytes, smallest
 * rung = 10,009,963 bytes — Node 2 logs 2026-12-22T02:34Z) before
 * Discord ever saw it. Cap at 19.5 MiB: under the 20 MiB limit with
 * multipart margin, quality rung 1 (480/12/128) accepted as-is.
 */
export const MAX_GIF_BYTES = Math.floor(19.5 * 1024 * 1024);
/**
 * Embed-GIF size ladder (MT 2026-12-21: keep quality, shave not far):
 * rung 1 is the exact current recipe (480px, 12fps, palette128,
 * bayer5, first 10s); only when a rung exceeds MAX_GIF_BYTES (or
 * Discord answers 413) shave colors, then width/fps, down to
 * 256/8/64 as the last resort. Never raise fps above the current 12.
 */
export const DM_GIF_LADDER = [
  { width: 480, fps: 12, durationSec: 10, maxColors: 128 },
  { width: 480, fps: 12, durationSec: 10, maxColors: 96 },
  { width: 432, fps: 12, durationSec: 10, maxColors: 96 },
  { width: 384, fps: 10, durationSec: 10, maxColors: 80 },
  { width: 320, fps: 10, durationSec: 10, maxColors: 64 },
  { width: 256, fps: 8, durationSec: 10, maxColors: 64 },
] as const;
export type DmGifRung = (typeof DM_GIF_LADDER)[number];
/** GIF logical-screen dimensions from the header, no decoder needed. */
export function gifDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length < 10 || bytes[0] !== 0x47 || bytes[1] !== 0x49 || bytes[2] !== 0x46) return undefined;
  return { width: bytes[6]! | (bytes[7]! << 8), height: bytes[8]! | (bytes[9]! << 8) };
}

/**
 * Adult-lane model filter (MT 2026-12-21): submitting with models:[]
 * let ANY Horde worker answer — a censored Llama-3.2-3B-Instruct took
 * the job and refused with "server boundaries regarding explicit
 * content". Adult Mode must only ever route to uncensored / RP models
 * built for mature conversation. Curated names are live-verified
 * against Horde status/models 2026-12-21; at request time we also
 * discover currently-online models whose names carry uncensored/RP
 * markers, so the lane survives worker churn without ever widening
 * to generic instruct models.
 */
export const ADULT_HORDE_MODELS = [
  "koboldcpp/L3-8B-Stheno-v3.2",
  "aphrodite/TheDrummer/Skyfall-31B-v4.2",
  "koboldcpp/Llama-3-Lumimaid-8B-v0.1",
  "koboldcpp/L3-8B-Lunaris-v1.i1-Q4_K_M",
  "koboldcpp/L3-Super-Nova-RP-8B",
  "koboldcpp/mini-magnum-12b-v1.1",
  "koboldcpp/L3-8B-Stheno-v3.2-SynthRP-r1_Q5_K_M-650",
  "koboldcpp/gemma-4-31B-it-heretic",
  "koboldcpp/G4-MeroMero-26B-A4B-it-uncensored-heretic",
  "koboldcpp/Gemma-4-E4B-it-Ultra-Uncensored-Heretic",
  "koboldcpp/Qwen3.5-35B-A3B-heretic-v2",
  "koboldcpp/RPBizkit-Gemma4-v2-26B-A4B",
] as const;
const ADULT_MODEL_MARKER = /(uncensored|heretic|abliterated|stheno|lumimaid|lunaris|skyfall|magnum|super[-_ ]?nova[-_ ]?rp|synthrp|rp\b|roleplay|erp)/i;
const ADULT_MODEL_BLOCK = /(instruct|coder|debug|base)/i;
/** Online adult-capable models from a Horde status/models payload. */
export function adultHordeModelsFromStatus(payload: unknown): string[] {
  if (!Array.isArray(payload)) return [];
  const online = new Map<string, number>();
  for (const entry of payload as Array<{ name?: unknown; count?: unknown }>) {
    if (typeof entry?.name !== "string" || typeof entry?.count !== "number" || entry.count <= 0) continue;
    online.set(entry.name, Math.max(online.get(entry.name) ?? 0, entry.count));
  }
  const curated = ADULT_HORDE_MODELS.filter((name) => online.has(name));
  const discovered = [...online.keys()]
    .filter((name) => !curated.includes(name as typeof ADULT_HORDE_MODELS[number]))
    .filter((name) => ADULT_MODEL_MARKER.test(name) && !ADULT_MODEL_BLOCK.test(name.replace(/uncensored|heretic|abliterated/gi, "")))
    .sort((a, b) => (online.get(b) ?? 0) - (online.get(a) ?? 0));
  return [...curated, ...discovered];
}
/** A censored-model refusal must never be posted or stored as a reply. */
export function isAdultRefusal(text: string): boolean {
  return /\b(?:boundaries regarding|explicit content|server (?:has|rules|boundaries|guidelines)|community guidelines|content (?:policy|guidelines)|i (?:can'?t|cannot|won'?t|am unable to|must decline)|not (?:able|allowed) to (?:help|assist|engage|continue)|keep (?:it|things|the conversation) (?:clean|appropriate|pg)|alternative ideas that|within these guidelines|as an ai)\b/i.test(text);
}

/**
 * Single-reply guard (MT 2026-12-21): raw-completion models happily
 * continue the User:/Athena: transcript, inventing the user's next line
 * and answering it in the same post. Cut everything from the first
 * transcript label onward and strip a leading "Athena:" prefix, so one
 * DM always gets exactly one Athena reply — and poisoned history turns
 * are cleaned before they can teach the model to do it again.
 */
const DM_LABEL = String.raw`(?:User|Human|MT|Athena|Stella|Assistant|AI)`;
const DM_LABEL_LINE = new RegExp(String.raw`(?:^|\n)[ \t>*_]*(?:\*\*|__)?[ \t]*(${DM_LABEL})[ \t]*(?:\*\*|__)?[ \t]*:[ \t]*(?:\*\*|__)?[ \t]*`, "gi");
// Meta-reasoning about the reply itself (tone choices, "keep it playful",
// "I made that choice…") is never part of the message MT should see.
const DM_META = /\b(?:I (?:made|chose|decided|should have|realized|think it'?s time)|keep (?:it|the tone|the conversation)|the tone|tone (?:light|playful|choice)|meta(?:-reasoning| commentary)?|conversation (?:open|flow|going|go with)|no pressure(?: language)?|open-ended|playful opener|staying focused|sexualizing|in the (?:first|previous) response|my (?:response|reply) (?:should|will|is)|let the conversation)\b/i;
// Transcript-scaffolding leak (MT 2026-12-21): a model ended its reply
// with a markdown code fence, "# END of Private DM Transcript", and a
// huge backtick run — scaffolding, never message text. Cut at the
// earliest such marker: an END-of-…-Transcript line (heading/bold/rule
// decoration allowed, prose mentioning it mid-sentence is kept), a code
// fence whose info string or body carries transcript / a standalone
// uppercase END marker (a legit code fence that merely uses "end"
// inline or as a lowercase block keyword is kept), and strip stray
// trailing backtick runs below.
const DM_TRANSCRIPT_END = /(?:^|\n)[ \t]*(?:#{1,6}[ \t]*)?(?:[-=*_~]{2,}[ \t]*)?(?:\*\*|__)?[ \t]*[[(`]?[ \t]*(?:END[ \t]+(?:OF[ \t]+)?(?:[A-Za-z]+[ \t]+){0,3}?TRANSCRIPT|(?:[A-Za-z]+[ \t]+){0,3}?TRANSCRIPT[ \t]*[-—:][ \t]*END)\b[^\n]*/i;
const DM_FENCE_LINE = /^[ \t]*(`{3,}|~{3,})([^\n]*)$/;
const DM_FENCE_LEAK = /\btranscript\b/i;
const DM_FENCE_END_LINE = /(?:^|\n)[ \t]*(?:#{1,6}[ \t]*)?(?:[-=*_~]{2,}[ \t]*)?END[ \t]*[.!:]?[ \t]*(?:\n|$)/;

function cutDmTranscriptLeak(text: string): string {
  let cut = text.length;
  const endMarker = DM_TRANSCRIPT_END.exec(text);
  if (endMarker) cut = Math.min(cut, endMarker.index + (text[endMarker.index] === "\n" ? 1 : 0));
  // Walk fence blocks (opening line through its closing line or EOF);
  // a leaking fence is cut at its opening line so no stray ``` remains.
  let offset = 0;
  let open: { marker: string; info: string; start: number; bodyStart: number } | undefined;
  for (const line of text.split("\n")) {
    const fence = DM_FENCE_LINE.exec(line);
    if (fence && !open) {
      open = { marker: fence[1]!, info: fence[2] ?? "", start: offset, bodyStart: offset + line.length + 1 };
    } else if (fence && open && fence[1]![0] === open.marker[0] && fence[1]!.length >= open.marker.length
      && !(fence[2] ?? "").trim()) {
      const block = `${open.info}\n${text.slice(open.bodyStart, offset)}`;
      if (DM_FENCE_LEAK.test(block) || DM_FENCE_END_LINE.test(block) || /\bend\b/i.test(open.info) || !text.slice(open.bodyStart, offset).trim()) cut = Math.min(cut, open.start);
      open = undefined;
    }
    offset += line.length + 1;
  }
  if (open) {
    const block = `${open.info}\n${text.slice(open.bodyStart)}`;
    if (DM_FENCE_LEAK.test(block) || DM_FENCE_END_LINE.test(block) || /\bend\b/i.test(open.info) || !text.slice(open.bodyStart).trim()) cut = Math.min(cut, open.start);
  }
  return text.slice(0, cut).trimEnd();
}

/** Strip stray trailing backtick runs; a legit fence's closing ``` and
 *  inline `code` endings are preserved. */
function stripDmTrailingBackticks(text: string): string {
  let out = text.trimEnd();
  for (;;) {
    const ownLine = /(?:^|\n)[ \t]*(`{3,})[ \t]*$/.exec(out);
    if (ownLine) {
      // An even number of fence lines before it means this run opens
      // (or is) a stray fence; odd means it closes a legit code block.
      const before = out.slice(0, ownLine.index);
      const fenceLines = before.split("\n").filter((line) => DM_FENCE_LINE.test(line)).length;
      if (fenceLines % 2 === 1) return out;
      out = before.trimEnd();
      continue;
    }
    const inlineRun = /[ \t]*`{4,}[ \t]*$/.exec(out);
    // A matching earlier run means a legit multi-backtick code span.
    if (inlineRun && inlineRun.index > 0 && !/`{4,}/.test(out.slice(0, inlineRun.index))) {
      out = out.slice(0, inlineRun.index).trimEnd();
      continue;
    }
    return out;
  }
}


// Dataset/transcript garbage leak (MT 2026-12-21): an RP model finished
// its reply, then continued into training-data scaffolding — "Sent via
// Discord by @AthenaBot#9999 on your request. (1/2)", empty code fences,
// and a list of invented other users' dialogue ("@LilyAnon - …",
// "Thanks! - LilyAnon", "… - NuruMassage"). None of that is message
// text. Cut at the earliest such marker; a single sign-off attribution
// or an in-sentence @mention is legitimate and kept.
const DM_GARBAGE_LINE = /^[ \t]*(?:Sent via (?:Discord|the app)\b[^ \n]*(?:[ \t]+by[ \t]+@\S+)?[^\n]*|\(\d+[ \t]*\/[ \t]*\d+\)[ \t]*|@[\w.-]{2,}(?:#\d{4})?[ \t]+[-—:][ \t]+\S.*|[`~]{3,}[ \t]+[`~]{3,}[`~ \t]*)$/im;
const DM_ATTRIBUTION_LINE = /^[^\n]{1,160}?[ \t]+[-—][ \t]*[A-Z][\w.-]*\d*[ \t]*$/;
export function dmReplyHasGarbageLeak(text: string): boolean {
  const raw = String(text ?? "");
  if (DM_GARBAGE_LINE.test(raw)) return true;
  const attributions = raw.split("\n").filter((line) => DM_ATTRIBUTION_LINE.test(line.trim()));
  if (attributions.length >= 2) return true;
  // Two or more empty/whitespace-only code fences in a row.
  return /(?:^|\n)[ \t]*`{3,}[^\n]*\n[ \t]*\n?[ \t]*`{3,}[ \t]*(?:\n[ \t]*`{3,}[^\n]*\n[ \t]*\n?[ \t]*`{3,}[ \t]*)+/.test(raw)
    || /(?:^|\n)[ \t]*`{3,}[ \t]*\n[ \t]*`{3,}[ \t]*\n[ \t]*`{3,}/.test(raw);
}
function cutDmGarbageLeak(text: string): string {
  let cut = text.length;
  const marker = DM_GARBAGE_LINE.exec(text);
  if (marker) cut = Math.min(cut, marker.index);
  // Invented-dialogue attribution list: 2+ "… - Name" lines means the
  // model left the conversation; cut at the first of them.
  const lines = text.split("\n");
  const attributionAt: number[] = [];
  let offset = 0;
  for (const line of lines) {
    if (DM_ATTRIBUTION_LINE.test(line.trim())) attributionAt.push(offset);
    offset += line.length + 1;
  }
  if (attributionAt.length >= 2) cut = Math.min(cut, attributionAt[0]!);
  return text.slice(0, cut).trimEnd();
}

function dmNorm(text: string): string {
  return text.toLowerCase().replace(/[*_>"“”'’`]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

/** Drop repeated paragraphs/lines and repeated long sentences (loop guard). */
function dedupeDmText(text: string): string {
  const seenBlocks = new Set<string>();
  const blocks: string[] = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines: string[] = [];
    for (const line of block.split("\n")) {
      const key = dmNorm(line);
      if (key && seenBlocks.has(key)) continue;
      if (key) seenBlocks.add(key);
      lines.push(line);
    }
    const joined = lines.join("\n").trim();
    if (!joined) continue;
    // Sentence-level loop: same long sentence said again in one block.
    const sentences = joined.match(/[^.!?…]+[.!?…]+["”']?\s*|[^.!?…]+$/g) ?? [joined];
    const seenSentences = new Set<string>();
    const kept = sentences.filter((sentence) => {
      const key = dmNorm(sentence);
      if (key.split(" ").length < 4) return true;
      if (seenSentences.has(key)) return false;
      seenSentences.add(key);
      return true;
    });
    blocks.push(kept.join("").trim());
  }
  return blocks.filter(Boolean).join("\n\n").trim();
}

export function singleDmReply(text: string): string {
  // Cut transcript scaffolding first, so a labeled/meta reply before it
  // is still selected normally and poisoned history cleans on read.
  const raw = cutDmGarbageLeak(cutDmTranscriptLeak(String(text ?? "").trim()));
  if (!raw) return "";
  // Split on transcript labels, plain or markdown-bold (**Athena:**) —
  // the bold form slipped past the first guard and looped (MT 2026-12-21).
  const segments: Array<{ label?: string; body: string }> = [];
  let last = 0;
  let pendingLabel: string | undefined;
  for (const match of raw.matchAll(DM_LABEL_LINE)) {
    const index = match.index ?? 0;
    segments.push({ ...(pendingLabel ? { label: pendingLabel } : {}), body: raw.slice(last, index) });
    pendingLabel = match[1]?.toLowerCase();
    last = index + match[0].length;
  }
  segments.push({ ...(pendingLabel ? { label: pendingLabel } : {}), body: raw.slice(last) });

  const preamble = dedupeDmText(segments[0]?.body ?? "");
  const athena = segments.find((s) => s.label === "athena" || s.label === "stella" || s.label === "assistant" || s.label === "ai");
  let out: string;
  if (athena && (!preamble || DM_META.test(preamble))) {
    // Meta-reasoning preamble + a labeled reply: the labeled reply is the
    // message; everything after it (repeats, more meta) is dropped.
    out = dedupeDmText(athena.body);
  } else {
    out = preamble;
  }
  // Strip leftover meta paragraphs when real content remains.
  const paragraphs = out.split(/\n{2,}/).filter(Boolean);
  const nonMeta = paragraphs.filter((p) => !DM_META.test(p));
  if (nonMeta.length > 0 && nonMeta.length < paragraphs.length) out = nonMeta.join("\n\n");
  out = stripDmTrailingBackticks(out);
  out = out.replace(/^(?:[*_> ]*)(?:Athena|Stella|Assistant|AI)[*_]*\s*:\s*[*_]*\s*/i, "").trim();
  // Unwrap a fully bold/quoted reply (**"…"** as the whole message).
  out = out.replace(/^(?:\*\*|__)([\s\S]+)(?:\*\*|__)$/, "$1").trim();
  const quoted = out.match(/^["“]([\s\S]+)["”]$/);
  if (quoted?.[1] && !quoted[1].includes("\n")) out = quoted[1].trim();
  return stripDmTrailingBackticks(out).slice(0, 2000).trim();
}
const singleReplyRule = (name: string) =>
  `Reply with exactly one message as ${name} only. Never write the user's lines, never continue a transcript, never prefix your reply with '${name}:', never explain your reasoning or tone choices, never repeat yourself, never invent other people, usernames, or dialogue attributions, and stop after your reply.`;

export class DiscordDmAdultModeStore {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    this.db.exec("CREATE TABLE IF NOT EXISTS discord_dm_preferences(tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,adult_mode INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL,PRIMARY KEY(tenant_id,user_id)) STRICT; CREATE TABLE IF NOT EXISTS discord_dm_adult_history(id INTEGER PRIMARY KEY AUTOINCREMENT,tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,role TEXT NOT NULL,text TEXT NOT NULL,created_at TEXT NOT NULL) STRICT; CREATE TABLE IF NOT EXISTS discord_dm_processed(tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,message_id TEXT NOT NULL,processed_at TEXT NOT NULL,PRIMARY KEY(tenant_id,user_id,message_id)) STRICT");
  }
  adultMode(tenantId: string, userId: string): boolean {
    const row = this.db.prepare("SELECT adult_mode AS value FROM discord_dm_preferences WHERE tenant_id=? AND user_id=?").get(tenantId,userId) as {value?:number}|undefined;
    return row?.value === 1;
  }
  claimMessage(tenantId: string, userId: string, messageId: string): boolean {
    const result = this.db.prepare("INSERT OR IGNORE INTO discord_dm_processed(tenant_id,user_id,message_id,processed_at) VALUES(?,?,?,?)").run(tenantId,userId,messageId,new Date().toISOString());
    return Number(result.changes) === 1;
  }
  setAdultMode(tenantId: string, userId: string, enabled: boolean): void {
    this.db.prepare("INSERT INTO discord_dm_preferences(tenant_id,user_id,adult_mode,updated_at) VALUES(?,?,?,?) ON CONFLICT(tenant_id,user_id) DO UPDATE SET adult_mode=excluded.adult_mode,updated_at=excluded.updated_at").run(tenantId,userId,enabled?1:0,new Date().toISOString());
  }
  adultHistory(tenantId: string, userId: string, limit = 16): Array<{role:string;text:string}> {
    const rows = this.db.prepare("SELECT role,text FROM discord_dm_adult_history WHERE tenant_id=? AND user_id=? ORDER BY id DESC LIMIT ?").all(tenantId,userId,limit) as Array<{role:string;text:string}>;
    // Poison clean on read: stored loop/meta replies are sanitized (and
    // dropped if nothing real remains) so they can't teach repetition.
    const cleaned: Array<{role:string;text:string}> = [];
    for (const row of rows.reverse()) {
      const text = row.role === "user" ? cutDmGarbageLeak(cutDmTranscriptLeak(row.text)).slice(0, 1200) : singleDmReply(row.text).slice(0, 1200);
      if (!text) continue;
      const prev = cleaned[cleaned.length - 1];
      if (prev && prev.role === row.role && dmNorm(prev.text) === dmNorm(text)) continue;
      cleaned.push({ role: row.role, text });
    }
    return cleaned;
  }
  appendAdultTurn(tenantId: string, userId: string, userText: string, assistantText: string): void {
    const now = new Date().toISOString();
    const insert = this.db.prepare("INSERT INTO discord_dm_adult_history(tenant_id,user_id,role,text,created_at) VALUES(?,?,?,?,?)");
    insert.run(tenantId,userId,"user",userText.slice(0,2000),now);
    insert.run(tenantId,userId,"assistant",singleDmReply(assistantText).slice(0,2000),now);
    this.db.prepare("DELETE FROM discord_dm_adult_history WHERE tenant_id=? AND user_id=? AND id NOT IN (SELECT id FROM discord_dm_adult_history WHERE tenant_id=? AND user_id=? ORDER BY id DESC LIMIT 100)").run(tenantId,userId,tenantId,userId);
  }
  close(): void { this.db.close(); }
}

/**
 * Routes only owner-linked Discord DMs through Apollo's hosted Stellar
 * assistant API. Replies are embeds with the emoji-link control strip
 * (🎞️/🚫 special-GIF toggle, 🗑️ delete; no components, plain-text
 * footer), falling back to the plain-text sender if the embed POST
 * fails. A 60s DM sweep over MT's DM channel catches messages the
 * gateway missed; cursor + special-GIF slot persist in the dev-store.
 *
 * Lane routing (MT 2026-12-21): natural-language intent, reply in kind
 * (voice->voice, image->image, video->GIF slot/analysis/video), with
 * round-robin provider pools per lane (see dm-lane-router.ts). Lane
 * executors are injected adapters — until provider choices land, an
 * unwired lane degrades honestly in the embed instead of faking a
 * reply. The chat lane keeps the existing stellar-core chain unless a
 * chat executor is injected. MT is the template user; future users
 * enter through the 18+ age-verification gate at account creation.
 */
export class DiscordDmAdultModeAssistant {
  private readonly settings: DiscordDmAdultModeStore;
  private state?: PrivateDmState;
  /** JSON snapshot of state as last loaded/persisted; persist merges
   *  only locally-dirty fields over the fresh persisted record. */
  private stateSnapshot?: string;
  private devStore: DevStoreLike | undefined;
  private devStoreChecked = false;
  private lastSweepAt = 0;
  private sweepRunning = false;
  private sweepDisabledLogged = false;
  private gifQueue: Promise<unknown> = Promise.resolve();
  private readonly backgroundReplies = new Set<Promise<void>>();
  private rotationPromise: Promise<DmLaneRotation> | undefined;
  /** Persona webhook per public channel (token memory-only, never stored/logged). */
  private readonly webhookCache = new Map<string, { id: string; token: string } | undefined>();
  private botAvatarPromise: Promise<string | undefined> | undefined;
  private readonly userMessageDeleted = new Set<string>();
  private readonly deleteTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastPendingRestoreAt = 0;
  private lastOrphanSweepAt = 0;
  private readonly pendingPersistRetries = new Set<string>();
  private lastPublicStateRefreshAt = Date.now();
  private readonly deleteAttempts = new Map<string, number>();
  private chainConfig: DmChainConfig | undefined;
  /** Sister decision per message (stable across embed/webhook/reply
   *  persona lookups for the same message). */
  private readonly sisterDecisions = new Map<string, SisterDecision>();
  /** Puck-pass embed per trigger message: posted by the addressed
   *  sister, then edited in place into the answering sister's
   *  reply (avatar/author swap, one message). */
  private readonly puckMessages = new Map<string, string>();
  /** Bot-to-bot pacing exchanges per public channel (MT 2026-12-22). */
  private readonly pacingExchanges = new Map<string, PacingExchange>();
  private readonly pacingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  constructor(private readonly options: {
    client: AssistantClient;
    sender: ChatProviderSenderV1;
    databasePath: string;
    resolveIdentity?: IdentityResolver;
    waitMs?: number;
    /** Total wait (incl. background continuation) before a timeout reply. */
    backgroundWaitMs?: number;
    pollMs?: number;
    discordBotToken?: string;
    fetchImpl?: typeof fetch;
    controlBaseUrl?: string;
    devStore?: DevStoreLike;
    sweepTenantId?: string;
    sweepConnectionId?: string;
    sweepChannelId?: string;
    /** Owner Discord user id for the sandbox bypass; defaults to DEV_STORE_DISCORD_USER_ID / MT. */
    ownerDiscordUserId?: string;
    ffmpegBinary?: string;
    /** Horde poll interval override for !img (tests). */
    imgHordePollMs?: number;
    /** Injected lane adapters; absent lane = honest degrade, never fake. */
    laneExecutors?: DmLaneExecutors;
    /** DM/public chain config; defaults to DM_LANE_CHAIN_JSON env (non-secret). */
    laneChainConfig?: DmChainConfig;
    intentClassifier?: DmIntentClassifier;
    laneRotation?: DmLaneRotation;
    /** Surface scope. Public = guild channels, Stella, no adult lane,
     *  separate dev-store record/gallery/memory (MT 2026-12-21). */
    scope?: DiscordEmbedScope;
    /** Bot Discord user id for mention triggers (public). */
    botDiscordUserId?: string;
    /** Injected TTS (tests); defaults to strict-free Cloudflare Aura. */
    synthesizeVoice?: (text: string, scope: DiscordEmbedScope) => Promise<DmVoiceClip>;
    /** Injected VC speech (tests); defaults to the loopback voice worker. */
    speakInVoiceChannel?: (input: { guildId: string; channelId: string; clip: DmVoiceClip }) => Promise<boolean>;
    /** Public self-clean delay override (tests); default 10 minutes. */
    selfDeleteMs?: number;
    /** Env for the Wan lane (HF_TOKEN); defaults to process.env. */
    wanEnv?: NodeJS.ProcessEnv;
    /** Bot-to-bot pacing overrides (tests): roll + scheduler. */
    pacingRandom?: () => number;
    pacingSchedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  }) {
    this.settings = new DiscordDmAdultModeStore(options.databasePath);
    // Prime the alias cache so the sync gateway gate can see configured
    // aliases (max 3, owner/admin only) without an async state load.
    void this.loadState().catch(() => undefined);
    // Self-cleaning must survive deploys: re-arm persisted public
    // deletes at boot, not only when the next triggering public
    // message happens to arrive (overdue embeds sat past 10 min
    // across restarts — MT 2026-12-22).
    if (this.isPublic()) void this.restorePendingDeletes().catch(() => undefined);
  }
  /** Configured extra aliases from cached state (sync gateway gate). */
  cachedAliases(): string[] { return (this.state?.embedSettings?.aliases ?? []).slice(0, 3); }
  close(): void {
    for (const timer of this.pacingTimers.values()) clearTimeout(timer);
    this.pacingTimers.clear();
    this.settings.close();
  }
  /** Resolves when background poll continuations have replied (tests/shutdown). */
  async whenIdle(): Promise<void> { await Promise.allSettled([...this.backgroundReplies]); }

  private botToken(): string {
    return (this.options.discordBotToken ?? process.env.DISCORD_BOT_TOKEN ?? "").trim();
  }
  private fetchImpl(): typeof fetch { return this.options.fetchImpl ?? fetch; }
  private dmChannelId(): string {
    return (this.options.sweepChannelId ?? process.env.DEV_STORE_CHANNEL_ID ?? MT_DM_CHANNEL_ID).trim();
  }
  private ownerDiscordUserId(): string {
    return (this.options.ownerDiscordUserId ?? process.env.DEV_STORE_DISCORD_USER_ID ?? MT_DISCORD_USER_ID).trim();
  }
  private scope(): DiscordEmbedScope { return this.options.scope ?? "private"; }
  private isPublic(): boolean { return this.scope() === "public"; }
  private displayName(): string { return this.isPublic() ? "Stella" : "Athena"; }
  private botAvatarCached: string | undefined;
  /** Alias-based persona (MT 2026-12-22): whoever is addressed
   *  answers, on either surface — "hey Athena" in public gets
   *  Athena, "yo Stella" in DM gets Stella. Configured aliases from
   *  the settings cog count too. Unaddressed = surface default.
   *  Memory stays surface-separated regardless of persona.
   *  Name anywhere (MT corrected 2026-12-22): in DMs, the home
   *  server, and the home stream the name triggers at the beginning,
   *  middle, or end — "isn't that right Athena?" is Athena. Only
   *  cross-stream Twitch keeps the strict up-front/summon rules, so
   *  casual mentions cannot summon a bot into someone else's stream.
   *  Earliest named persona wins when both sisters are mentioned. */
  private addressedPersona(message: DmMessage): string {
    const aliases = this.state?.embedSettings?.aliases ?? [];
    const names = ["Athena", "Stella", "spmt", ...aliases.slice(0, 3)]; // max 3 aliases (MT 2026-12-22)
    let best: { name: string; index: number } | undefined;
    for (const name of names) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = new RegExp(`(^|[^A-Za-z0-9_])@?${escaped}(?![A-Za-z0-9_])`, "i").exec(message.text);
      if (match && (!best || match.index < best.index)) best = { name, index: match.index };
    }
    if (best) return best.name.toLowerCase() === "spmt" ? "Stella" : best.name;
    return this.displayName();
  }
  /** Sisters (MT 2026-12-22): Athena/Stella share one central
   *  storage per surface. Who answers may differ from who was
   *  addressed — interest handoff (bored sister calls the other in)
   *  or busy takeover (jugglers). Commands never hand off. The
   *  decision is cached per message so embed, webhook name, voice
   *  and reply all agree on who answered. */
  private sisterDecision(message: DmMessage, addressedOverride?: string): SisterDecision {
    const cached = this.sisterDecisions.get(message.messageId);
    if (cached) return cached;
    const addressedRaw = addressedOverride ?? this.addressedPersona(message);
    const addressed: SisterName = isSisterName(addressedRaw) ? addressedRaw : this.displayName() as SisterName;
    const isCommand = /^\s*[!/]/.test(message.text);
    const decision = isCommand
      ? { persona: addressed }
      : decideSister(addressed, message.text, this.state?.embedSettings);
    if (this.sisterDecisions.size > 200) this.sisterDecisions.clear();
    this.sisterDecisions.set(message.messageId, decision);
    if (decision.handoff) {
      console.info(`[sisters] ${decision.handoff.from} -> ${decision.persona} (${decision.handoff.reason}${decision.handoff.interest ? `: ${decision.handoff.interest}` : ""}) scope=${this.scope()}`);
    }
    return decision;
  }
  private personaFor(message: DmMessage): string {
    return this.sisterDecision(message).persona;
  }
  private stateKey(): string { return discordEmbedStateKey(this.scope()); }
  private galleryLinkFor(message: DmMessage): string | undefined {
    const secret = resolvePrivateDmControlSecret() || this.botToken();
    return secret
      ? dmGalleryUrl(this.options.controlBaseUrl ?? privateDmControlBaseUrl(), message.channelId, secret, this.scope())
      : undefined;
  }

  /** Embed with persona footer; public footers also carry the user's
   *  prompt (MT 2026-12-21) because their message is deleted once the
   *  reply lands — the embed is the self-cleaning record of the convo. */
  private personaEmbed(message: DmMessage, text: string, provider?: string) {
    return buildPersonaEmbed(text, provider, this.personaFor(message), {
      ...(this.state?.embedSettings ? { settings: this.state.embedSettings } : {}),
      ...(this.botAvatarCached ? { fallbackAvatarUrl: this.botAvatarCached } : {}),
      prompterName: message.displayName || message.username || "user",
      ...(message.avatarUrl ? { prompterAvatarUrl: message.avatarUrl } : {}),
      prompt: message.text,
      handoff: Boolean(this.sisterDecision(message).handoff),
      ...(this.isPublic() ? { deleteAtMs: Date.now() + (this.options.selfDeleteMs ?? 600_000) } : {}),
    });
  }

  private botAvatarUrl(): Promise<string | undefined> {
    if (!this.botAvatarPromise) {
      this.botAvatarPromise = (async () => {
        const token = this.botToken();
        if (!token) return undefined;
        const me = await discordRest(token, "GET", "/users/@me", undefined, this.fetchImpl()).catch(() => undefined);
        const body = me?.body as { id?: unknown; avatar?: unknown } | null;
        const url = typeof body?.id === "string" && typeof body?.avatar === "string"
          ? `https://cdn.discordapp.com/avatars/${body.id}/${body.avatar}.png?size=128`
          : undefined;
        // Populate the sync cache personaEmbed reads; without this the
        // embed logo/thumbnail fallback was a dead favicon URL and
        // Discord rendered neither (MT screenshot 2026-12-22).
        if (url) this.botAvatarCached = url;
        else this.botAvatarPromise = undefined; // allow a later retry
        return url;
      })();
    }
    return this.botAvatarPromise;
  }

  /** Puck pass: addressed sister posts the pass embed; replyEmbed
   *  edits that same message into the answering sister's reply.
   *  Best-effort — failure just means the reply posts normally. */
  private async postPuckPass(message: DmMessage, decision: SisterDecision): Promise<void> {
    if (!decision.handoff || this.puckMessages.has(message.messageId)) return;
    try {
      const embed = buildPersonaEmbed(puckPassText(decision), undefined, decision.handoff.from, {
        ...(this.state?.embedSettings ? { settings: this.state.embedSettings } : {}),
        ...(this.botAvatarCached ? { fallbackAvatarUrl: this.botAvatarCached } : {}),
        handoff: true,
      });
      const posted = await this.postMessage(message,
        { embeds: [embed], allowed_mentions: { parse: [] } },
        undefined, { username: decision.handoff.from });
      if (posted.id) {
        this.puckMessages.set(message.messageId, posted.id);
        // Register self-delete NOW, not after generation: a redeploy
        // while the answering sister is still thinking orphaned the
        // pass embed forever (MT 2026-12-22). Final schedule dedupes.
        if (this.isPublic()) await this.scheduleSelfDelete(message, [posted.id]);
      }
    } catch (error) {
      console.error("[sisters] puck pass post failed:", error instanceof Error ? error.message : "unknown error");
    }
  }

  /** Persona webhook for a public channel: Stella posts as Stella
   *  (username/avatar override), not as the SPMT bot. Created on first
   *  use (needs Manage Webhooks); any failure falls back to bot posts.
   *  The webhook token lives only in this in-memory cache. */
  private async personaWebhook(channelId: string): Promise<{ id: string; token: string } | undefined> {
    if (this.webhookCache.has(channelId)) return this.webhookCache.get(channelId);
    const token = this.botToken();
    let hook: { id: string; token: string } | undefined;
    if (token) {
      const list = await discordRest(token, "GET", `/channels/${channelId}/webhooks`, undefined, this.fetchImpl()).catch(() => undefined);
      if (list?.status === 200 && Array.isArray(list.body)) {
        const mine = (list.body as Array<Record<string, unknown>>)
          .find((item) => item.name === "Stella" && typeof item.id === "string" && typeof item.token === "string");
        if (mine) hook = { id: mine.id as string, token: mine.token as string };
        else {
          const created = await discordRest(token, "POST", `/channels/${channelId}/webhooks`,
            { name: "Stella" }, this.fetchImpl()).catch(() => undefined);
          const body = created?.body as { id?: unknown; token?: unknown } | null;
          if (typeof body?.id === "string" && typeof body?.token === "string") {
            hook = { id: body.id, token: body.token };
          } else {
            console.error(`[discord-public] persona webhook unavailable channel=${channelId} status=${created?.status ?? "?"}; posting as bot`);
          }
        }
      }
    }
    this.webhookCache.set(channelId, hook);
    return hook;
  }

  /**
   * Post one message (embed and/or single attachment). Public surface
   * goes through the Stella persona webhook when available; private
   * DMs post as the bot with a reply reference, unless the caller asks
   * for a plain follow-up directly below the previous message (voice
   * notes — MT 2026-12-22: a second reply reference adds the quoted
   * message header and the gap he doesn't want). Returns the posted
   * message id + first attachment URL.
   */
  private async postMessage(
    message: DmMessage,
    payload: Record<string, unknown>,
    file?: { bytes: Buffer; contentType: string; filename: string },
    options?: { reply?: boolean; username?: string },
  ): Promise<{ id: string; url?: string; attachmentId?: string; status: number }> {
    const token = this.botToken();
    const send = async (url: string, body: Record<string, unknown>, auth: boolean) => {
      if (file) {
        const form = new FormData();
        form.append("payload_json", JSON.stringify(body));
        form.append("files[0]", new Blob([Uint8Array.from(file.bytes)], { type: file.contentType }), file.filename);
        return this.fetchImpl()(url, {
          method: "POST",
          headers: { ...(auth ? { authorization: `Bot ${token}` } : {}),
            "user-agent": "DiscordBot (https://spacemountain.live, 1.0)" },
          body: form, signal: AbortSignal.timeout(60_000),
        });
      }
      return this.fetchImpl()(url, {
        method: "POST",
        headers: { ...(auth ? { authorization: `Bot ${token}` } : {}),
          "content-type": "application/json",
          "user-agent": "DiscordBot (https://spacemountain.live, 1.0)" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
      });
    };
    const parse = async (response: Response) => {
      const body = await response.json().catch(() => null) as
        { id?: unknown; attachments?: Array<{ id?: unknown; url?: unknown }> } | null;
      const url = body?.attachments?.[0]?.url;
      const attachmentId = body?.attachments?.[0]?.id;
      return { id: typeof body?.id === "string" ? body.id : "", status: response.status,
        ...(typeof url === "string" ? { url } : {}),
        ...(typeof attachmentId === "string" ? { attachmentId } : {}) };
    };
    if (this.isPublic()) {
      const hook = await this.personaWebhook(message.channelId).catch(() => undefined);
      if (hook) {
        const avatarUrl = await this.botAvatarUrl().catch(() => undefined);
        const response = await send(
          `https://discord.com/api/v10/webhooks/${hook.id}/${hook.token}?wait=true`,
          { ...payload, username: options?.username ?? this.personaFor(message), ...(avatarUrl ? { avatar_url: avatarUrl } : {}) },
          false).catch(() => undefined);
        if (response?.ok) {
          const posted = await parse(response);
          if (posted.id) return posted;
        } else if (response) {
          console.error(`[discord-public] webhook post HTTP ${response.status}; falling back to bot post`);
        }
      }
    }
    const response = await send(
      `https://discord.com/api/v10/channels/${message.channelId}/messages`,
      { ...payload,
        ...(this.isPublic() || options?.reply === false ? {} : { message_reference: { message_id: message.messageId, fail_if_not_exists: false } }) },
      true);
    return parse(response);
  }

  /** Delete the user's public trigger message once our reply is up;
   *  its text already lives in the embed footer. Needs Manage
   *  Messages — failure is logged, never blocks the reply. */
  private async deleteUserMessage(message: DmMessage): Promise<void> {
    // Bot-to-bot: the source bot's message is half the exchange and
    // stays readable (our own embeds self-delete on their own timer;
    // another owner's bot message is never ours to delete).
    if (!this.isPublic() || message.isBot || this.userMessageDeleted.has(message.messageId)) return;
    this.userMessageDeleted.add(message.messageId);
    const token = this.botToken();
    if (!token) return;
    const gone = await deleteDiscordMessage(token, message.channelId, message.messageId, this.fetchImpl())
      .catch(() => false);
    if (!gone) console.error(`[discord-public] could not delete user message=${message.messageId} (Manage Messages?)`);
  }

  /**
   * Public self-cleaning (MT 2026-12-21): chat embeds + voice notes
   * delete themselves ~10min after posting. Persisted in the public
   * state record so a restart inside the window still cleans up.
   * Archived gallery media is never queued here.
   */
  private async scheduleSelfDelete(message: DmMessage, messageIds: string[]): Promise<void> {
    if (!this.isPublic() || messageIds.length === 0) return;
    const deleteAt = Date.now() + (this.options.selfDeleteMs ?? 600_000);
    const state = await this.loadState().catch(() => undefined);
    if (state) {
      const pending = [...(state.pendingDeletes ?? [])];
      for (const id of messageIds) {
        if (!pending.some((item) => item.messageId === id)) {
          pending.push({ channelId: message.channelId, messageId: id, deleteAt });
        }
      }
      pending.sort((a, b) => a.deleteAt - b.deleteAt);
      this.state = { ...state, pendingDeletes: pending.slice(0, 500) };
      const persisted = await this.persistState();
      if (!persisted) {
        // Timer is armed either way, but a redeploy before deleteAt
        // would orphan these if the dev-store save never landed.
        // Retry the registration once shortly; orphan sweep backstops.
        console.error(`[discord-public] pending-delete persist failed ids=${messageIds.join(",")}; retrying registration in 30s`);
        for (const id of messageIds) {
          if (this.pendingPersistRetries.has(id)) continue;
          this.pendingPersistRetries.add(id);
          const retry = setTimeout(() => {
            this.pendingPersistRetries.delete(id);
            void this.scheduleSelfDelete(message, [id]).catch(() => undefined);
          }, 30_000);
          retry.unref?.();
        }
      }
    }
    for (const id of messageIds) this.armDeleteTimer(message.channelId, id, deleteAt);
  }

  private armDeleteTimer(channelId: string, messageId: string, deleteAt: number): void {
    if (this.deleteTimers.has(messageId)) return;
    const delay = Math.max(0, deleteAt - Date.now());
    const timer = setTimeout(() => {
      this.deleteTimers.delete(messageId);
      void (async () => {
        const token = this.botToken();
        const gone = token
          ? await deleteDiscordMessage(token, channelId, messageId, this.fetchImpl()).catch(() => false)
          : false;
        if (!gone) {
          // A failed delete used to drop the pending entry anyway, so
          // one 429/403 left the embed up forever. Keep it queued and
          // retry with a bounded attempt count.
          const attempts = (this.deleteAttempts.get(messageId) ?? 0) + 1;
          this.deleteAttempts.set(messageId, attempts);
          if (attempts <= 12) {
            console.error(`[discord-public] self-delete failed message=${messageId} attempt=${attempts}; retrying in 30s`);
            this.armDeleteTimer(channelId, messageId, Date.now() + 30_000);
            return;
          }
          console.error(`[discord-public] self-delete giving up message=${messageId} after ${attempts} attempts`);
        }
        this.deleteAttempts.delete(messageId);
        const state = await this.loadState().catch(() => undefined);
        if (state?.pendingDeletes?.some((item) => item.messageId === messageId)) {
          this.state = { ...state, pendingDeletes: state.pendingDeletes.filter((item) => item.messageId !== messageId) };
          await this.persistState();
        }
      })();
    }, delay);
    timer.unref?.();
    this.deleteTimers.set(messageId, timer);
  }

  /**
   * Orphan sweep (MT 2026-12-22): redeploys used to orphan public
   * embeds posted before their pending-delete registration landed
   * (puck pass during generation, chat embed during voice synth, a
   * failed/clobbered dev-store save). Pending deletes live in the
   * dev-store, not Turso, so boot re-arm covers registered ones;
   * this scan of known public channels covers the rest. Only our
   * own persona embeds with no attachment (gallery media carries an
   * attachment and stays) and our voice notes, older than the
   * self-clean window plus grace. Throttled hourly per process.
   */
  private async sweepOrphanPublicMessages(state: PrivateDmState | undefined, extraChannelId?: string): Promise<void> {
    if (!this.isPublic() || Date.now() - this.lastOrphanSweepAt < 3_600_000) return;
    const token = this.botToken();
    if (!token) return;
    const channels = [...new Set([
      ...(extraChannelId ? [extraChannelId] : []),
      ...(state?.pendingDeletes ?? []).map((item) => item.channelId),
      ...(state?.gallery ?? []).map((item) => item.channelId).filter((id): id is string => Boolean(id)),
      ...(state?.gifChannelId ? [state.gifChannelId] : []),
    ])].slice(0, 10);
    if (channels.length === 0) return;
    this.lastOrphanSweepAt = Date.now();
    const cutoff = Date.now() - ((this.options.selfDeleteMs ?? 600_000) + 120_000);
    const botId = this.options.botDiscordUserId ?? process.env.DISCORD_CLIENT_ID;
    for (const channelId of channels) {
      const listed = await discordRest(token, "GET",
        `/channels/${channelId}/messages?limit=100`, undefined, this.fetchImpl()).catch(() => undefined);
      if (listed?.status !== 200 || !Array.isArray(listed.body)) continue;
      for (const raw of listed.body as Array<Record<string, unknown>>) {
        const id = typeof raw.id === "string" ? raw.id : "";
        const at = typeof raw.timestamp === "string" ? Date.parse(raw.timestamp) : NaN;
        if (!id || !Number.isFinite(at) || at > cutoff) continue;
        const author = raw.author as Record<string, unknown> | undefined;
        const ours = Boolean(raw.webhook_id) || (botId !== undefined && author?.id === botId);
        if (!ours) continue;
        const attachments = Array.isArray(raw.attachments) ? raw.attachments as Array<Record<string, unknown>> : [];
        const embeds = Array.isArray(raw.embeds) ? raw.embeds as Array<Record<string, unknown>> : [];
        const personaEmbed = attachments.length === 0 && embeds.some((embed) => {
          const name = (embed.author as Record<string, unknown> | undefined)?.name;
          return typeof name === "string" && /^(Athena|Stella)\b/.test(name);
        });
        const voiceNote = attachments.length > 0 && attachments.every((item) =>
          typeof item.filename === "string" && /^voice-(message|reply)\./.test(item.filename));
        if (!personaEmbed && !voiceNote) continue;
        if (await deleteDiscordMessage(token, channelId, id, this.fetchImpl()).catch(() => false)) {
          console.info(`[discord-public] orphan sweep deleted message=${id} channel=${channelId}`);
        }
      }
    }
  }

  private async restorePendingDeletes(extraChannelId?: string): Promise<void> {
    if (!this.isPublic()) return;
    // Throttled, not one-shot: a 429 on the boot load must not disable
    // cleanup for the life of the process.
    if (Date.now() - this.lastPendingRestoreAt < 30_000) return;
    this.lastPendingRestoreAt = Date.now();
    const state = await this.loadState().catch(() => undefined);
    if (!state) { this.lastPendingRestoreAt = 0; return; }
    for (const item of state?.pendingDeletes ?? []) {
      this.armDeleteTimer(item.channelId, item.messageId, item.deleteAt);
    }
    void this.sweepOrphanPublicMessages(state, extraChannelId).catch(() => undefined);
  }

  /**
   * Speaker toggle ON: speak the reply as a Discord voice note right
   * after the embed. Adult Mode replies are NEVER sent to standard
   * TTS (adult isolation — no non-adult provider sees adult text);
   * the embed still posts, the voice note is honestly skipped.
   * Returns the voice-note message id (for public self-cleaning).
   */
  private async speakReply(message: DmMessage, voiceText: string): Promise<string | undefined> {
    const state = await this.loadState().catch(() => undefined);
    if (!state?.voiceEnabled) return undefined;
    if (!this.isPublic() && state.adultMode) {
      console.info("[discord-dm] voice note skipped: adult isolation (no standard TTS for adult text)");
      return undefined;
    }
    try {
      const clip = this.options.synthesizeVoice
        ? await this.options.synthesizeVoice(voiceText, this.scope())
        : await synthesizeDmVoice(voiceText, { scope: this.scope(), persona: this.personaFor(message), fetchImpl: this.fetchImpl() });
      // Voice-channel text chat (MT 2026-12-22): speak live in the
      // voice channel itself; no voice note to tap play on. Any
      // failure falls back to the voice note below, never silence.
      if (await this.trySpeakInVoiceChannel(message, clip)) return undefined;
      return await this.postVoiceNote(message, clip, voiceText);
    } catch (error) {
      console.error("[discord-dm] voice note failed (embed already posted):",
        error instanceof Error ? error.message : "unknown error");
      return undefined;
    }
  }

  private channelTypeCache = new Map<string, number>();
  private async trySpeakInVoiceChannel(message: DmMessage, clip: DmVoiceClip): Promise<boolean> {
    if (!this.isPublic() || !message.guildId) return false;
    try {
      if (this.options.speakInVoiceChannel) {
        return await this.options.speakInVoiceChannel({ guildId: message.guildId, channelId: message.channelId, clip });
      }
      let type = this.channelTypeCache.get(message.channelId);
      if (type === undefined) {
        const token = this.botToken();
        if (!token) return false;
        const channel = await discordRest(token, "GET", `/channels/${message.channelId}`, undefined, this.fetchImpl()).catch(() => undefined);
        type = typeof (channel?.body as { type?: unknown } | undefined)?.type === "number"
          ? (channel!.body as { type: number }).type : -1;
        this.channelTypeCache.set(message.channelId, type);
      }
      if (type !== 2 && type !== 13) return false; // voice / stage channel text chat only
      const credential = (process.env.HEARMEOUT_WORKER_CREDENTIAL ?? "").trim();
      if (!credential) { console.error("[discord-public] VC speech skipped: voice worker credential not provisioned"); return false; }
      const origin = (process.env.HEARMEOUT_VOICE_BRIDGE_ORIGIN ?? `http://127.0.0.1:${process.env.HEARMEOUT_VOICE_PORT ?? "3215"}`).replace(/\/$/, "");
      const response = await this.fetchImpl()(`${origin}/vc-speak`, {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({ guildId: message.guildId, channelId: message.channelId, contentType: clip.contentType, audioBase64: clip.bytes.toString("base64") }),
        signal: AbortSignal.timeout(240_000),
      });
      if (!response.ok) {
        console.error(`[discord-public] VC speech failed status=${response.status}; falling back to voice note`);
        return false;
      }
      console.info(`[discord-public] spoke live in voice channel=${message.channelId}`);
      return true;
    } catch (error) {
      console.error("[discord-public] VC speech failed; falling back to voice note:",
        error instanceof Error ? error.message : "unknown error");
      return false;
    }
  }

  private async postVoiceNote(message: DmMessage, clip: DmVoiceClip, voiceText: string): Promise<string | undefined> {
    const isOgg = clip.contentType === "audio/ogg"
      || clip.bytes.subarray(0, 4).toString("ascii") === "OggS";
    if (isOgg) {
      const meta = await this.voiceMeta(clip.bytes, voiceText).catch(() => undefined);
      const posted = await this.postMessage(message, {
        flags: 8192, // IS_VOICE_MESSAGE
        attachments: [{ id: 0, filename: "voice-message.ogg",
          duration_secs: meta?.durationSecs ?? Math.max(1, voiceText.length / 14),
          waveform: meta?.waveform ?? syntheticWaveform() }],
        allowed_mentions: { parse: [] },
      }, { bytes: clip.bytes, contentType: "audio/ogg", filename: "voice-message.ogg" }, { reply: false })
        .catch(() => undefined);
      if (posted?.id) {
        if (this.isPublic()) await this.scheduleSelfDelete(message, [posted.id]);
        return posted.id;
      }
      console.error(`[discord-dm] voice-message post failed status=${posted?.status ?? "?"}; falling back to audio attachment`);
    }
    const extension = clip.contentType === "audio/ogg" ? "ogg" : "mp3";
    const posted = await this.postMessage(message, {
      attachments: [{ id: 0, filename: `voice-reply.${extension}` }],
      allowed_mentions: { parse: [] },
    }, { bytes: clip.bytes, contentType: clip.contentType, filename: `voice-reply.${extension}` }, { reply: false })
      .catch(() => undefined);
    if (posted?.id && this.isPublic()) await this.scheduleSelfDelete(message, [posted.id]);
    return posted?.id || undefined;
  }

  /** Real duration + waveform peaks via ffmpeg decode to 16k mono PCM;
   *  undefined when ffmpeg is unavailable (caller estimates). */
  private async voiceMeta(bytes: Buffer, _voiceText: string): Promise<{ durationSecs: number; waveform: string } | undefined> {
    const binary = await this.resolveFfmpeg();
    if (!binary) return undefined;
    const directory = await mkdtemp(join(tmpdir(), "apollo-dm-voice-"));
    try {
      const { writeFile } = await import("node:fs/promises");
      const inputPath = join(directory, "voice.ogg");
      const wavPath = join(directory, "voice.wav");
      await writeFile(inputPath, bytes);
      const ok = await new Promise<boolean>((resolve) => {
        execFile(binary, ["-hide_banner", "-loglevel", "error", "-threads", "1", "-y",
          "-i", inputPath, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wavPath],
          { timeout: 60_000, maxBuffer: 1024 * 1024 }, (error) => resolve(!error));
      });
      if (!ok) return undefined;
      const wav = await readFile(wavPath);
      const dataAt = wav.indexOf("data");
      if (dataAt < 0 || wav.length <= dataAt + 8) return undefined;
      const pcm = wav.subarray(dataAt + 8);
      const samples = Math.floor(pcm.length / 2);
      if (samples === 0) return undefined;
      const buckets = 64;
      const peaks: number[] = [];
      for (let bucket = 0; bucket < buckets; bucket += 1) {
        const start = Math.floor((bucket * samples) / buckets);
        const end = Math.max(start + 1, Math.floor(((bucket + 1) * samples) / buckets));
        let peak = 0;
        for (let i = start; i < end && i < samples; i += 1) {
          peak = Math.max(peak, Math.abs(pcm.readInt16LE(i * 2)));
        }
        peaks.push(Math.min(255, Math.round((peak / 32768) * 255)));
      }
      return { durationSecs: samples / 16000, waveform: Buffer.from(peaks).toString("base64") };
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private trackBackground(task: Promise<void>): void {
    this.backgroundReplies.add(task);
    void task.finally(() => this.backgroundReplies.delete(task));
  }
  /**
   * Owner sandbox: MT's own DM channel + MT's Discord user id, both from
   * server-side config (never from the message beyond the author id
   * Discord itself stamps). This is the only identity-bypass surface.
   */
  private isOwnerSandbox(message: DmMessage): boolean {
    return message.channelId === this.dmChannelId()
      && message.providerUserId === this.ownerDiscordUserId();
  }

  private async store(): Promise<DevStoreLike | undefined> {
    if (this.options.devStore) return this.options.devStore.enabled ? this.options.devStore : undefined;
    if (!this.devStoreChecked) {
      this.devStoreChecked = true;
      this.devStore = await loadPrivateDmDevStore();
    }
    return this.devStore;
  }

  private async loadState(): Promise<PrivateDmState | undefined> {
    const store = await this.store();
    if (!store) return this.state;
    try {
      // Reload every time: the StreamWeaver web process toggles adult
      // mode / GIF / gallery Set-GIF in the same dev-store record, and a
      // forever-cached copy here made the 🔞 toggle reset on the next
      // message (stale lock strip, standard lane, and persistState
      // clobbering the toggle back off). Fresh persisted fields win;
      // only the sweep cursor merges monotonically so a reload mid-sweep
      // can never rewind it.
      const raw = await store.load(this.stateKey());
      if ((raw === null || raw === undefined) && this.state) return this.state;
      const fresh = normalizePrivateDmState(raw);
      const cursor = [this.state?.lastKnownId, fresh.lastKnownId]
        .filter((id): id is string => Boolean(id))
        .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)).at(-1);
      this.state = { ...fresh, ...(cursor ? { lastKnownId: cursor } : {}) };
      this.stateSnapshot = JSON.stringify(this.state);
    } catch (error) {
      console.error("[discord-dm] dev-store state load failed:", error instanceof Error ? error.message : "unknown error");
      return this.state;
    }
    return this.state;
  }

  private async persistState(): Promise<boolean> {
    if (!this.state) return false;
    const store = await this.store();
    if (!store) return false;
    // One retry: a single Discord blip during save used to lose a
    // just-archived GIF/selection silently while the reply said
    // "saved" (MT 2026-12-22 gallery items vanishing).
    for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // Merge over the fresh persisted record: fields this process
      // changed since its last load win, everything else (adult toggle,
      // GIF slot, gallery Set-GIF from the web process) is preserved —
      // a whole-record overwrite is what reset the adult toggle.
      const raw = await store.load(this.stateKey()).catch(() => undefined);
      if (raw !== null && raw !== undefined && this.stateSnapshot) {
        const fresh = normalizePrivateDmState(raw) as unknown as Record<string, unknown>;
        const snapshot = JSON.parse(this.stateSnapshot) as Record<string, unknown>;
        const local = this.state as unknown as Record<string, unknown>;
        const merged: Record<string, unknown> = { ...fresh };
        for (const key of Object.keys(local)) {
          if (JSON.stringify(local[key]) !== JSON.stringify(snapshot[key])) merged[key] = local[key];
        }
        // Pending deletes merge by diff, never whole-array: a dirty
        // local array used to clobber registrations another process
        // added since our snapshot, orphaning those embeds across
        // the next redeploy. Apply only our adds/removes to fresh.
        {
          const snap = Array.isArray(snapshot.pendingDeletes) ? snapshot.pendingDeletes as Array<{channelId:string;messageId:string;deleteAt:number}> : [];
          const localPending = Array.isArray(local.pendingDeletes) ? local.pendingDeletes as Array<{channelId:string;messageId:string;deleteAt:number}> : [];
          const freshPending = Array.isArray(fresh.pendingDeletes) ? fresh.pendingDeletes as Array<{channelId:string;messageId:string;deleteAt:number}> : [];
          const snapIds = new Set(snap.map((i) => i.messageId));
          const localIds = new Set(localPending.map((i) => i.messageId));
          const byId = new Map(freshPending.filter((i) => localIds.has(i.messageId) || !snapIds.has(i.messageId)).map((i) => [i.messageId, i]));
          for (const item of localPending) {
            const existing = byId.get(item.messageId);
            if (!existing || item.deleteAt < existing.deleteAt) byId.set(item.messageId, item);
          }
          merged.pendingDeletes = [...byId.values()].sort((a,b) => a.deleteAt - b.deleteAt).slice(0, 500);
        }
        const cursor = [merged.lastKnownId, fresh.lastKnownId]
          .filter((id): id is string => typeof id === "string")
          .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)).at(-1);
        if (cursor) merged.lastKnownId = cursor;
        // Gallery is union-merged, never whole-array overwritten: a
        // concurrent web toggle/delete or another archive must not
        // lose items (MT 2026-12-21 missing gallery images/GIF).
        this.state = mergeGalleryInto(
          merged as unknown as PrivateDmState,
          fresh as unknown as PrivateDmState);
      }
      await savePrivateDmState(store, this.state, this.scope(), { freshAlreadyMerged: true });
      this.stateSnapshot = JSON.stringify(this.state);
      return true;
    } catch (error) {
      console.error(`[discord-dm] dev-store state save failed (attempt ${attempt + 1}):`, error instanceof Error ? error.message : "unknown error");
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    }
    return false;
  }

  private laneChain(): DmChainConfig {
    if (!this.chainConfig) {
      this.chainConfig = this.options.laneChainConfig
        ?? parseDmChainConfigJson(process.env.DM_LANE_CHAIN_JSON);
    }
    return this.chainConfig;
  }

  private rotation(): Promise<DmLaneRotation> {
    if (this.options.laneRotation) return Promise.resolve(this.options.laneRotation);
    if (!this.rotationPromise) {
      this.rotationPromise = this.store().then((store) => new DmLaneRotation(this.laneChain(), {
        surface: "dm",
        persistence: devStoreRotationPersistence(store, undefined, (note) =>
          console.error(`[discord-dm] ${note}; lane state is memory-only`)),
        onEvent: (note) => console.info(note),
      })).catch(() => new DmLaneRotation(this.laneChain(), { surface: "dm" }));
    }
    return this.rotationPromise;
  }

  async handle(message: DmMessage): Promise<void> {
    if (message.provider !== "discord" || message.guildId || message.isBot || !message.text.trim()) return;
    await this.botAvatarUrl().catch(() => undefined); // embed logo/thumbnail default
    let identity: { userId: string; tenantRole?: string | null } | undefined;
    let identityError: string | undefined;
    try {
      identity = await (this.options.resolveIdentity ?? resolveProviderIdentity)(this.options.client as SpmtClient,message.tenantId,"discord",message.providerUserId);
    } catch (error) {
      identityError = error instanceof Error ? error.message : "unknown error";
    }
    if (!identity || identity.tenantRole !== "owner") {
      if (this.isOwnerSandbox(message)) {
        // Owner sandbox bypass (2026-12-21 Hello): MT's Discord identity
        // is not linked to an active SPMT user under the sweep tenant, so
        // resolve 404s (or resolves non-owner) and the DM died before the
        // claim. MT in his own configured DM channel IS the owner for
        // this sandbox surface — proceed instead of going silent. Keep
        // the canonical userId when resolve succeeded; only a failed
        // resolve falls back to a stable synthetic owner id. No
        // grandfather/link is created here: minting a second SPMT user
        // for MT would split his identity from his real owner account.
        const userId = identity?.userId ?? `discord-owner-${message.providerUserId}`;
        console.info(`[discord-dm] owner-sandbox-bypass tenant=${message.tenantId} message=${message.messageId} user=${userId} reason=${identity ? `role=${identity.tenantRole ?? "null"}` : `resolve-failed: ${identityError}`}`);
        identity = { userId, tenantRole: "owner" };
      } else if (message.channelId === this.dmChannelId()) {
        // Never silent in the owner channel: a DM there that we cannot
        // attribute to the owner (config drift, unlinked identity) still
        // gets one honest reply, claimed first so sweep/gateway replays
        // cannot spam it.
        console.error(`[discord-dm] identity resolve failed in owner channel tenant=${message.tenantId} message=${message.messageId} author=${message.providerUserId}: ${identityError ?? `role=${identity?.tenantRole ?? "null"}`}`);
        if (this.settings.claimMessage(message.tenantId,`discord-unresolved-${message.providerUserId}`,message.messageId)) {
          await this.failureReply(message, undefined,
            "your Discord identity isn't linked to the owner account yet, so I can't run this as you").catch((replyError) => {
            console.error("[discord-dm] identity failure reply itself failed:",
              replyError instanceof Error ? replyError.message : "unknown error");
          });
        }
        return;
      } else {
        // Unlinked/non-owner DMs elsewhere are ignored (no passive
        // identity, no reply to strangers), but never silently in logs.
        if (identityError) {
          console.error(`[discord-dm] identity resolve failed tenant=${message.tenantId} message=${message.messageId}: ${identityError}`);
        } else {
          console.info(`[discord-dm] ignoring DM from non-owner role=${identity?.tenantRole} tenant=${message.tenantId} message=${message.messageId}`);
        }
        return;
      }
    }
    if (!this.settings.claimMessage(message.tenantId,identity.userId,message.messageId)) {
      console.info(`[discord-dm] DM already claimed, skipping duplicate message=${message.messageId}`);
      return;
    }
    console.info(`[discord-dm] claimed DM message=${message.messageId} tenant=${message.tenantId}; reply owed`);

    const action = adultModeCommand(message.text);
    const dmState = await this.loadState().catch(() => undefined);
    const enabled = dmState ? Boolean(dmState.adultMode)
      : this.settings.adultMode(message.tenantId,identity.userId);
    if (action) {
      const next = action === "status" ? enabled : action === "on" ? true : action === "off" ? false : !enabled;
      if (action !== "status") {
        this.settings.setAdultMode(message.tenantId,identity.userId,next);
        if (dmState) { dmState.adultMode = next; this.state = dmState; await this.persistState(); }
      }
      await this.reply(message, action === "status"
        ? `Adult Mode is ${enabled ? "ON 🔞 — adult lane only, isolated memory" : "OFF 🔒 — standard lane"}.`
        : next
          ? "Adult Mode is now ON 🔞. Adult messages go only to the adult-capable lane with its own memory — never the standard providers, so refusals can't poison standard replies."
          : "Adult Mode is now OFF 🔒. Back to the standard lane and standard memory; adult context stays isolated.");
      return;
    }

    if (/^!(help|commands)\b/i.test(message.text.trim())) {
      await this.reply(message, "🤖 **How to use me here (private DM)**\n"
        + "• Just talk — Athena answers; address Stella by name and Stella answers here too.\n"
        + "• `!img <description>` — generate an image (saved to your private gallery). `!img` alone — gallery link (browse / set shown GIF / delete).\n"
        + "• `!vid <description>` — motion clip. Your PC worker renders real Wan video first while its tab is open; otherwise Agnes Video 2.5 Flash makes a true 5s clip on its $0 trial (standard mode only), and if that lane is benched/unsealed I make a server GIF right here (no quota, no cooldown — works from your phone). Attach an image + `!vid <motion>` to animate your image the same way.\n"
        + "• `!gif <description>` — server GIF on purpose: a generated still animated on this node (ripple/ember/sparkle/sway by your words), saved to your gallery.\n"
        + "• `!mimic` + attach BOTH an image (who) and a video (the motion) in one message — the image performs that motion.\n"
        + "• `!local <description>` — queue video for YOUR PC GPU (browser worker, no quota). Open the signed link I reply with, one click auto-starts it, clip posts back here + gallery.\n"
        + "• Send any video/GIF alone — I convert + save it as your shown GIF (no looking, just saving).\n"
        + "• `adult on` / `adult off` (or 🔞/🔒 on a reply) — adult lane with isolated memory; adult images/video stay private-only.\n"
        + "• `voice on` / `voice off` (or 🔊/🔇) — every reply also spoken as a voice note.\n"
        + "• 🎞️/🚫 show/hide the GIF · 🗑️ deletes that reply.\n"
        + "!mimic is the only lane still on free HF ZeroGPU (~5 GPU-min/day shared); !vid/!gif never burn that quota.");
      return;
    }
    const imgCommand = parseImgCommand(message.text);
    if (imgCommand) {
      await this.handleImgCommand(message, imgCommand.prompt, enabled);
      return;
    }
    const gifCommand = parseGifCommand(message.text);
    if (gifCommand) {
      await this.handleServerGifCommand(message, gifCommand.prompt, enabled, "gif");
      return;
    }
    const vidCommand = parseVidCommand(message.text);
    if (vidCommand) {
      await this.handleWanCommand(message, { kind: "vid", prompt: vidCommand.prompt }, enabled);
      return;
    }
    const mimicCommand = parseMimicCommand(message.text);
    if (mimicCommand) {
      await this.handleWanCommand(message, { kind: "mimic", prompt: mimicCommand.prompt }, enabled);
      return;
    }
    const localCommand = parseLocalCommand(message.text);
    if (localCommand) {
      await this.handleLocalCommand(message, localCommand.prompt, enabled);
      return;
    }
    const voiceAction = voiceModeCommand(message.text);
    if (voiceAction) {
      const state = await this.loadState().catch(() => undefined);
      const current = Boolean(state?.voiceEnabled);
      const next = voiceAction === "status" ? current
        : voiceAction === "on" ? true : voiceAction === "off" ? false : !current;
      if (state && voiceAction !== "status") {
        this.state = { ...state, voiceEnabled: next };
        await this.persistState();
      }
      await this.reply(message, next
        ? "Voice replies ON 🔊 — every reply now also arrives as a spoken voice note until you tap 🔊 or send `voice off`."
        : "Voice replies OFF 🔇 — text-only again.");
      return;
    }
    // Video/GIF attachment = convert + save, full stop (MT 2026-12-21:
    // "it doesn't even have to look at it"). This runs BEFORE Adult
    // Mode chat and lane routing so no AI ever describes/analyzes the
    // clip — the adult lane previously received "[Attachment]" and
    // hallucinated a description while nothing was saved.
    const mediaAttachments = (message.rich?.attachments ?? [])
      .filter((item) => isVideoAttachment(item) || isGifAttachment(item));
    if (mediaAttachments.length > 0) {
      const galleryLink = this.galleryLinkFor(message);
      // A successful capture IS the reply: one embed message carrying
      // the GIF attachment + control strip (MT 2026-12-21: no plain
      // "added a gif" message before the embed, nothing without a
      // trash can). Only failures still owe a separate embed note.
      const notes: string[] = [];
      for (const candidate of mediaAttachments) {
        const result = await this.captureSpecialGif(message, candidate, galleryLink).catch((error) => {
          console.error("[discord-dm] special GIF capture failed:", error instanceof Error ? error.message : "unknown error");
          return { note: "I couldn't save that as your special GIF — conversion failed on this node, so your special GIF is unchanged.", replied: false };
        });
        if (result && !result.replied) notes.push(result.note);
        else if (!result) notes.push("I couldn't save that as your special GIF, so it is unchanged.");
      }
      if (notes.length > 0) {
        await this.reply(message, [...notes,
          ...(galleryLink ? [`🖼️ Gallery: ${galleryLink}`] : [])].join("\n\n"));
      }
      return;
    }
    if (enabled) {
      await this.handleAdultChat(message, identity.userId);
      return;
    }
    // Natural-language lane routing, reply in kind by default. Only a
    // GIF-slot route captures the special GIF; a video sent for
    // analysis/generation goes to its lane instead.
    const attachments = message.rich?.attachments ?? [];
    const route = await routeDmIntentWithClassifier(
      { text: message.text, attachments }, this.options.intentClassifier);
    const gifCapture = route.mode === "gif-slot"
      ? await this.captureSpecialGif(message).catch((error) => {
          console.error("[discord-dm] special GIF capture failed:", error instanceof Error ? error.message : "unknown error");
          return undefined;
        })
      : undefined;
    // On success the capture embed already replied; only a failure
    // note still rides along with whatever answers the caption.
    const gifNote = gifCapture && !gifCapture.replied ? gifCapture.note : undefined;
    const bareAttachment = message.text.trim() === "[Attachment]";
    if (gifCapture?.replied && bareAttachment) return;
    if (gifNote && bareAttachment) {
      await this.reply(message, gifNote);
      return;
    }
    if (route.intent !== "chat" || this.options.laneExecutors?.chat) {
      const handled = await this.handleLane(message, route, identity.userId, enabled, gifNote);
      if (handled) return;
      // GIF-slot video with a caption and no video adapter: the GIF is
      // kept and the caption still gets a normal chat answer below.
    }
    if (bareAttachment && attachments.length > 0) {
      await this.reply(message,
        "I got that attachment, but I can't open that kind of file in DMs yet — tell me what you'd like done with it and I'll do my best in text.");
      return;
    }

    const dmDecision = this.sisterDecision(message);
    const dmPersona = dmDecision.persona;
    const presentation = {
      // One central storage: both sisters share personaId +
      // conversationId, so history written as Athena is read as
      // Stella and vice versa (worker history keys on both).
      personaId: SISTER_PERSONA_ID,
      displayName: dmPersona,
      instructions: [
        `You are ${dmPersona}, the owner's private Discord DM assistant.`,
        sisterInstructions(dmPersona, "private", dmDecision, this.state?.embedSettings),
        "Answer the latest message directly and naturally. Do not mention internal model names, Qwen, local inference, or provider routing.",
        singleReplyRule(dmPersona),
        "Adult Mode is disabled: keep the conversation within the standard assistant tone and boundaries.",
      ].join("\n"),
      memoryPolicy: "conversation" as const,
    };
    const requestKey = `discord-dm:${createHash("sha256").update(message.tenantId + ":" + identity.userId + ":" + message.messageId).digest("hex").slice(0,32)}`;
    // From the claim on, every exit owes MT a visible reply: success, or an
    // honest failure embed. Silence after claim is the bug this guards.
    const startedAt = Date.now();
    const releaseSister = markSisterBusy(dmPersona);
    await this.postPuckPass(message, dmDecision);
    try {
      const accepted = await this.options.client.invokeCommunityAssistant(message.tenantId, {
        userId: identity.userId,
        message: `Private Discord message from ${message.displayName || message.username}:\n${message.text}`,
        surface: "app",
        conversationId: `discord-private:${identity.userId}:standard`,
        routingPreference: "automatic",
        remember: true,
        presentation,
      },requestKey);
      if (accepted.status !== "accepted") {
        const reason = "reason" in accepted && typeof accepted.reason === "string" ? accepted.reason : "assistant unavailable";
        console.error(`[discord-dm] invoke unavailable message=${message.messageId}: ${reason}`);
        releaseSister();
        await this.failureReply(message, gifNote, `my assistant runtime is unavailable (${reason})`);
        return;
      }
      console.info(`[discord-dm] job accepted job=${accepted.jobId} message=${message.messageId}`);
      const syncDeadline = startedAt + (this.options.waitMs ?? 60_000);
      const handled = await this.pollJob(message, identity.userId, accepted.jobId, gifNote, syncDeadline);
      if (handled) { releaseSister(); return; }
      // Still running (slow provider chain / job retry): stop blocking the
      // sweep reconcile, keep polling in the background, reply when the job
      // lands or the total budget expires — never just go quiet.
      const totalDeadline = startedAt + (this.options.backgroundWaitMs ?? 600_000);
      console.info(`[discord-dm] job still running after sync wait, continuing in background job=${accepted.jobId} message=${message.messageId}`);
      const background = (async () => {
        try {
          const done = await this.pollJob(message, identity.userId, accepted.jobId, gifNote, totalDeadline);
          if (!done) {
            console.error(`[discord-dm] job timed out job=${accepted.jobId} message=${message.messageId}`);
            await this.failureReply(message, gifNote, "the reply timed out waiting on the provider chain");
          }
        } catch (error) {
          console.error(`[discord-dm] background poll failed job=${accepted.jobId} message=${message.messageId}:`,
            error instanceof Error ? error.message : "unknown error");
          await this.failureReply(message, gifNote, "checking on the reply failed").catch(() => undefined);
        }
      })();
      this.backgroundReplies.add(background);
      void background.finally(() => { this.backgroundReplies.delete(background); releaseSister(); });
    } catch (error) {
      releaseSister();
      console.error(`[discord-dm] invoke/poll failed message=${message.messageId}:`,
        error instanceof Error ? error.message : "unknown error");
      await this.failureReply(message, gifNote, "the request failed before a reply came back").catch((replyError) => {
        console.error("[discord-dm] failure reply itself failed:",
          replyError instanceof Error ? replyError.message : "unknown error");
      });
    }
  }

  /**
   * !img parity (legacy StreamWeaver): `!img <description>` generates on
   * the strict-free chain, stores the image as a DM attachment message,
   * archives it in the gallery index, and replies with the image embed
   * plus the signed gallery link. `!img` alone replies with the gallery
   * URL (generated images + archived GIFs, Set GIF, slideshow). Adult
   * Mode images are AI-Horde-only inside generateDmImage.
   */
  /**
   * !local (MT 2026-12-22): queue Wan text-to-video for MT's own PC
   * browser worker. The reply carries the signed worker link (existing
   * capability family, no new token); the page polls the queue,
   * renders on his GPU, and the clip posts back here + gallery.
   * Adult Mode prompts render only on MT's machine.
   */
  private async handleLocalCommand(message: DmMessage, prompt: string, adultMode: boolean): Promise<void> {
    const secret = resolvePrivateDmControlSecret() || this.botToken() || "";
    const baseUrl = this.options.controlBaseUrl ?? privateDmControlBaseUrl();
    if (!secret) {
      await this.reply(message, "🎬 Local GPU queue isn't available on this node yet (no control secret provisioned).");
      return;
    }
    const workerLink = localGpuWorkerUrl(baseUrl, message.channelId, secret);
    if (!prompt) {
      await this.reply(message,
        "🎬 **Local GPU worker** — one click on your PC (Chrome/Edge) and it auto-starts, no setup:\n"
        + `[▶ Open worker — auto-starts](${workerLink})\n\nThen send \`!local <description>\` or \`!vid <description>\` here and the clip renders on your GPU (no ZeroGPU quota) and posts back to this DM + gallery. The window shows progress and closes itself when done. Keep the link private — it is the worker key.`);
      return;
    }
    const queuedJob = await this.queueLocalJob(message, prompt, adultMode, "local");
    if (!queuedJob) {
      await this.reply(message, "🎬 Local GPU queue store isn't available right now, so that job wasn't queued.");
      return;
    }
    const { persisted, queued } = queuedJob;
    await this.reply(message, persisted
      ? `🎬 Queued for your PC GPU (${queued} in line): ${prompt.slice(0, 300)}\n`
        + `If the worker window isn't already open, one click starts it:\n[▶ Open worker — auto-starts](${workerLink})\n`
        + "It fills the prompt in itself, shows progress, posts the clip here + gallery, then closes. No quota spent."
      : "🎬 That local job didn't save to the queue store — send it again in a moment.");
    console.info(`[local-gpu] job queued id=${queuedJob.jobId} adult=${adultMode} persisted=${persisted}`);
  }

  /** Enqueue one browser-GPU job; returns queue position honesty. */
  private async queueLocalJob(
    message: DmMessage, prompt: string, adultMode: boolean,
    source: "local" | "vid-local-first" | "vid-hf-fallback",
  ): Promise<{ persisted: boolean; queued: number; ahead: number; jobId: string; workerLink: string } | undefined> {
    const secret = resolvePrivateDmControlSecret() || this.botToken() || "";
    if (!secret) return undefined;
    const state = await this.loadState().catch(() => undefined);
    if (!state) return undefined;
    const { jobs, job } = enqueueLocalGpuJob(state.localJobs, {
      prompt, channelId: message.channelId, adultMode, source,
    });
    this.state = { ...state, localJobs: jobs };
    const persisted = await this.persistState();
    const active = jobs.filter((entry) => entry.status === "queued" || entry.status === "claimed");
    return {
      persisted, queued: active.length,
      ahead: Math.max(0, active.findIndex((entry) => entry.id === job.id)),
      jobId: job.id,
      workerLink: localGpuWorkerUrl(
        this.options.controlBaseUrl ?? privateDmControlBaseUrl(), message.channelId, secret),
    };
  }

  private async handleImgCommand(message: DmMessage, prompt: string, adultMode: boolean): Promise<void> {
    const galleryLink = this.galleryLinkFor(message);
    if (!prompt) {
      const state = await this.loadState().catch(() => undefined);
      const count = state?.gallery?.length ?? 0;
      await this.reply(message, galleryLink
        ? `🖼️ ${this.isPublic() ? "Public gallery" : "Your gallery"} (${count} item${count === 1 ? "" : "s"} — generated images/videos + archived GIFs):\n${galleryLink}\n\nOpen it to browse, set any GIF as the shown special GIF, or delete items. Send \`!img <description>\`, \`!vid <description>\`, or \`!mimic\` with an image + video attached and I'll generate a new one.`
        : "🖼️ The gallery link isn't available on this node yet (no control secret provisioned). Send `!img <description>` and I'll still generate.");
      return;
    }
    if (adultMode) {
      // Adult Horde queue runs ~26min (MT 2026-12-21): ONE job polled
      // in the background up to 45min, ack embed right away with the
      // queue position/wait, image+gallery posted here when it lands.
      // Returning after the ack keeps the sweep + other DMs unblocked.
      let ackResolve: (info: DmHordeQueueInfo | undefined) => void = () => undefined;
      const ackInfo = new Promise<DmHordeQueueInfo | undefined>((resolve) => { ackResolve = resolve; });
      let settled = false;
      const background = (async () => {
        try {
          await this.finishImgCommand(message, prompt, true, galleryLink,
            (info) => ackResolve(info));
        } catch (error) {
          console.error("[discord-dm] adult !img generation failed:", error instanceof Error ? error.message : "unknown error");
          const reason = sanitizeHordeReason(error instanceof Error ? error.message : "");
          await this.failureReply(message, undefined,
            `the adult-capable image lane (AI Horde) didn't produce an image${reason ? ` (${reason})` : ""} — I won't downgrade adult prompts to standard providers`)
            .catch(() => undefined);
        } finally {
          settled = true;
          ackResolve(undefined);
        }
      })();
      this.backgroundReplies.add(background);
      void background.finally(() => this.backgroundReplies.delete(background));
      const ack = await Promise.race([
        ackInfo,
        background.then(() => undefined),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 25_000)),
      ]);
      if (!settled) {
        const waitMin = ack?.waitTimeSec ? Math.max(1, Math.round(ack.waitTimeSec / 60)) : undefined;
        const queue = [
          ack?.queuePosition ? `position ~${ack.queuePosition} in line` : undefined,
          waitMin ? `Horde estimates ~${waitMin} min` : undefined,
        ].filter(Boolean).join(", ");
        console.info(`[discord-dm] adult !img queued job=${ack?.jobId ?? "?"} waitSec=${ack?.waitTimeSec ?? "?"} position=${ack?.queuePosition ?? "?"} message=${message.messageId}`);
        await this.reply(message,
          `🖼️ On it — your image is queued on AI Horde (the adult-capable lane)${queue ? ` (${queue})` : ""}. ` +
          "That queue is slow, so I'll keep waiting in the background and post it + the gallery link here when it lands (up to ~45 min). " +
          "Keep chatting in the meantime; nothing else is blocked." +
          (ack?.warnings?.length ? `\nHorde warning: ${ack.warnings.join("; ")}` : ""),
          "ai-horde · adult").catch((error) => {
          console.error("[discord-dm] adult !img ack reply failed:", error instanceof Error ? error.message : "unknown error");
        });
      }
      return;
    }
    try {
      await this.finishImgCommand(message, prompt, false, galleryLink);
    } catch (error) {
      console.error("[discord-dm] !img generation failed:", error instanceof Error ? error.message : "unknown error");
      const reason = sanitizeHordeReason(error instanceof Error ? error.message : "");
      await this.failureReply(message, undefined,
        `every strict-free image provider failed or is benched right now${reason ? ` (${reason})` : ""}`);
    }
  }

  /** Generate + post attachment + archive gallery + reply with image. */
  private async finishImgCommand(
    message: DmMessage, prompt: string, adultMode: boolean,
    galleryLink: string | undefined,
    onHordeQueued?: (info: DmHordeQueueInfo) => void,
  ): Promise<void> {
    const generated = await generateDmImage(prompt, {
      adultMode, fetchImpl: this.fetchImpl(),
      ...(onHordeQueued ? { onHordeQueued } : {}),
      ...(this.options.imgHordePollMs ? { hordePollMs: this.options.imgHordePollMs } : {}),
    });
    let extension = generated.contentType.split("/")[1] ?? "png";
    let imageBytes = generated.bytes;
    let contentType = generated.contentType;
    if (generated.contentType === "image/gif") {
      const shrunk = await this.shrinkGifBytes(generated.bytes);
      if (!shrunk) throw new Error("generated GIF stayed too large for Discord upload even at the smallest size");
      imageBytes = shrunk;
    }
    const state = await this.loadState().catch(() => undefined);
    // ONE message total (MT 2026-12-21): the upload itself is the
    // Athena embed — image in the embed slot, prompt + gallery link
    // in the description, control strip patched on. No plain
    // "here's the photo" post before a second embed, and the image
    // message itself carries the trash can.
    const embedText = [
      `🖼️ ${prompt.slice(0, 500)}`,
      galleryLink ? `Gallery: ${galleryLink}` : undefined,
      state ? undefined : "(Gallery archive is unavailable on this node, so this one isn't saved to !img.)",
    ].filter(Boolean).join("\n\n");
    const posted = await this.postAttachment(
      message, imageBytes, contentType, `generated.${extension}`,
      embedText, generated.provider);
    if (!posted) throw new Error("Discord refused the generated image upload");
    if (state) {
      this.state = archiveDmGalleryItem(state, {
        kind: "image", messageId: posted.id, channelId: message.channelId, prompt: prompt.slice(0, 500),
        provider: generated.provider,
        ...(posted.url ? { url: posted.url } : {}),
        ...(posted.attachmentId ? { attachmentId: posted.attachmentId } : {}),
      });
      const archived = await this.persistState();
      console.info(`[discord-${this.scope()}] !img archived scope=${this.scope()} channel=${message.channelId} message=${posted.id} persisted=${archived}`);
      if (!archived) console.error(`[discord-${this.scope()}] !img gallery archive did NOT persist scope=${this.scope()} message=${posted.id}; gallery recovery scan is the backstop`);
    }
    const mediaEmbed = this.personaEmbed(message, embedText, generated.provider);
    if (contentType.startsWith("image/")) mediaEmbed.image = { url: `attachment://generated.${extension}` };
    await this.patchControls(message, posted.id, mediaEmbed);
    const voiceId = await this.speakReply(message,
      `Here's your image: ${prompt.slice(0, 300)}`);
    if (this.isPublic()) {
      await this.deleteUserMessage(message);
      if (voiceId) await this.scheduleSelfDelete(message, [voiceId]);
    }
  }

  /**
   * !vid / !mimic (MT 2026-12-21): real Wan 2.2 video on HF ZeroGPU
   * Spaces (dm-wan-video.ts), replacing Ken Burns. Adult Mode runs
   * ONLY on MT's own private Spaces (WAN_PRIVATE_*_SPACE) — gated here
   * AND in the Wan module, so an adult prompt/image never reaches a
   * community Space; adult stills come from the Horde lane. Private jobs
   * jump ahead of queued public jobs in the shared priority queue.
   * Public stays self-cleaning: ack + voice note self-delete, the
   * trigger message is deleted, the clip itself archives to the
   * public gallery like !img.
   */
  private async handleWanCommand(
    message: DmMessage, command: { kind: "vid" | "mimic"; prompt: string },
    adultMode: boolean,
  ): Promise<void> {
    const attachments = message.rich?.attachments ?? [];
    const imageAtt = attachments.find((item) => isImageAttachment(item));
    const videoAtt = attachments.find((item) => isVideoAttachment(item) && !isGifAttachment(item));
    const wanEnv = this.options.wanEnv ?? process.env;
    // !vid routing (MT 2026-12-22): private prompt-only !vid renders
    // on MT's PC browser worker FIRST while its heartbeat is fresh —
    // no ZeroGPU quota burned, adult prompts never leave his machine.
    // Worker offline -> server GIF lane on this node (dm-gif-lane.ts):
    // MT's one HF clip + ~24h cooldown was unworkable and phone users
    // cannot run the local worker, so !vid never burns HF quota now.
    // Attached-image !vid animates that image server-side too (the
    // image never leaves the node). !mimic alone stays HF — real
    // motion transfer is the one job worth explicit ZeroGPU minutes.
    // Public never touches MT's PC queue.
    const localEligible = command.kind === "vid" && Boolean(command.prompt)
      && !imageAtt && !this.isPublic();
    if (adultMode && command.kind === "mimic"
        && !privateWanSpace("animate", wanEnv)) {
      await this.reply(message,
        "🎭 Adult Mode !mimic needs your own private Hugging Face Space 🔞 — community Spaces must never see adult prompts, and yours isn't wired yet. "
        + "Adult !vid/!gif still work: the still comes from AI Horde and the animation never leaves this node.");
      return;
    }
    if (command.kind === "vid" && !command.prompt && !imageAtt) {
      await this.reply(message,
        "🎬 Usage: `!vid <description>` makes a motion clip (PC Wan video while your worker tab is open, otherwise a server GIF), or attach an image + `!vid <motion>` to animate your image. "
        + "`!mimic` needs BOTH an image (who) and a video (motion) attached in one message. `!help` lists everything.");
      return;
    }
    if (command.kind === "mimic" && (!imageAtt || !videoAtt)) {
      await this.reply(message,
        "🎭 `!mimic` needs BOTH attachments in one message: a reference image (who) + a driving video (the motion). "
        + `I got ${imageAtt ? "the image but no video" : videoAtt ? "the video but no image" : "neither"} — resend with both attached.`);
      return;
    }
    const hfConfigured = Boolean(((wanEnv).HF_TOKEN ?? "").trim());
    if (command.kind === "vid") {
      // Server GIF lane: attached image always animates on-node;
      // prompt-only goes local-first while MT's worker heartbeat is
      // fresh, otherwise server GIF (private AND public — phone
      // followers get motion with no quota and no PC).
      if (imageAtt) {
        await this.handleServerGifCommand(message, command.prompt, adultMode, "vid");
        return;
      }
      if (localEligible) {
        const state = await this.loadState().catch(() => undefined);
        const route = decideVidRoute({
          scope: "private", kind: "vid", hasImage: false, hasPrompt: true,
          workerOnline: localWorkerOnline(state), hfConfigured,
        });
        if (route === "local-first") {
          const queuedJob = await this.queueLocalJob(
            message, command.prompt, adultMode, "vid-local-first");
          if (queuedJob?.persisted) {
            await this.reply(message,
              `🎬 Rendering on your PC GPU (${queuedJob.ahead === 0 ? "next up" : `${queuedJob.ahead} ahead of it`}): ${command.prompt.slice(0, 300)}\n`
              + "Your browser worker is online, so !vid went local first — no quota spent. "
              + "The clip posts back here + your gallery when it renders; the worker window closes itself when done.");
            console.info(`[local-gpu] !vid routed local-first id=${queuedJob.jobId} adult=${adultMode}`);
            return;
          }
          // Local queue store unavailable: Agnes/GIF still work.
        }
      }
      // Agnes true-video lane (MT approved 2026-12-22): standard
      // mode only — adult prompts never leave the node/private
      // lanes. Any Agnes failure benches by cause inside the
      // adapter and falls through to the server GIF floor.
      if (!adultMode && agnesConfigured(wanEnv)) {
        // Background: Agnes polls for minutes; never block the sweep.
        const task = (async () => {
          if (!await this.handleAgnesVid(message, command.prompt)) {
            await this.handleServerGifCommand(message, command.prompt, adultMode, "vid");
          }
        })().catch((error) => {
          console.error("[agnes] background task failed:", error instanceof Error ? error.message : "unknown error");
        });
        this.trackBackground(task);
        return;
      }
      await this.handleServerGifCommand(message, command.prompt, adultMode, "vid");
      return;
    }
    if (!hfConfigured) {
      await this.reply(message,
        "🎬 The Wan video lane isn't sealed yet — HF_TOKEN is missing on this node, so no clip was generated and no quota spent. "
        + "Once MT seals the free Hugging Face token, !vid/!mimic light up.");
      return;
    }
    // Download inputs BEFORE the ack: the public ack deletes the
    // trigger message, and attachment URLs must not be trusted after.
    let image: WanMediaInput | undefined;
    let drivingVideo: WanMediaInput | undefined;
    try {
      if (imageAtt) image = await this.downloadAttachment(imageAtt, 8 * 1024 * 1024, "image");
      if (command.kind === "mimic" && videoAtt) {
        drivingVideo = await this.downloadAttachment(videoAtt, MAX_GIF_BYTES, "driving video");
      }
    } catch (error) {
      await this.failureReply(message, undefined,
        error instanceof Error ? error.message : "downloading your attachment failed");
      return;
    }
    const priority = this.isPublic() ? "public" as const : "private" as const;
    // Only !mimic reaches here now (!vid returned via local/server-GIF).
    await this.reply(message,
      "🎭 On it — Wan 2.2 Animate is putting your image through that motion. "
      + "This runs on a free Hugging Face ZeroGPU Space and takes a few minutes; I'll post the clip + gallery link here when it lands. "
      + "This is the one lane that spends HF ZeroGPU minutes, on purpose. "
      + wanQuotaNote(priority),
      "wan2.2-animate · hf-zerogpu")
      .catch((error) => {
        console.error("[discord-dm] wan ack reply failed:", error instanceof Error ? error.message : "unknown error");
      });
    const task = this.finishWanCommand(message, command, image, drivingVideo, adultMode).catch(async (error) => {
      console.error("[discord-dm] wan generation failed:", error instanceof Error ? error.message : "unknown error");
      // HF quota out / Space error on a private prompt-only !vid is
      // not a dead end: surface the real Space error, then queue the
      // same prompt on MT's PC GPU (honest queue + worker link).
      if (localEligible && error instanceof WanVideoError
          && ["quota", "space-error", "timeout", "not-configured"].includes(error.code)) {
        const queuedJob = await this.queueLocalJob(
          message, command.prompt, adultMode, "vid-hf-fallback").catch(() => undefined);
        if (queuedJob?.persisted) {
          await this.reply(message,
            `🎬 HF lane: ${error.message}.\n`
            + `Fell back to your PC GPU — queued (${queuedJob.ahead === 0 ? "next up" : `${queuedJob.ahead} ahead of it`}): ${command.prompt.slice(0, 300)}\n`
            + `One click on your PC starts the worker:\n[▶ Open worker — auto-starts](${queuedJob.workerLink})\n`
            + "Clip posts back here + gallery. No quota spent on the local lane.")
            .catch(() => undefined);
          console.info(`[local-gpu] !vid HF fallback queued id=${queuedJob.jobId} code=${error.code}`);
          return;
        }
      }
      if (error instanceof WanVideoError) {
        // Honest quota/gate/space note — no "send it again" retry push
        // against an exhausted free tier.
        await this.reply(message, `🎬 ${error.message}.`).catch(() => undefined);
      } else {
        await this.failureReply(message, undefined,
          sanitizeHordeReason(error instanceof Error ? error.message : "") || "the Wan video lane failed")
          .catch(() => undefined);
      }
    });
    this.trackBackground(task);
  }

  /**
   * Agnes Video 2.5 Flash !vid (MT approved 2026-12-22): true
   * 5s text-to-video on the $0 Angel User Trial for phone/console
   * followers. Standard mode only (caller gates adultMode, adapter
   * refuses it too). Returns false on ANY failure — bench already
   * armed by cause in the adapter — so the caller falls back to
   * the server GIF. Never bills silently: 402 / non-$0 charge
   * benches the lane 7 days.
   */
  private async handleAgnesVid(message: DmMessage, prompt: string): Promise<boolean> {
    await this.reply(message,
      `🎬 On it — true video via Agnes Video 2.5 Flash ($0 trial, 5s, 720P): ${prompt.slice(0, 160)}\n`
      + "If that lane hiccups I fall back to a server GIF automatically. Clip posts here + your gallery when it lands.",
      "agnes-video-2.5-flash · free-trial")
      .catch((error) => {
        console.error("[discord-dm] agnes ack failed:", error instanceof Error ? error.message : "unknown error");
      });
    try {
      const generated = await generateAgnesVideo(prompt, {
        env: this.options.wanEnv ?? process.env,
        fetchImpl: this.fetchImpl(),
      });
      const galleryLink = this.galleryLinkFor(message);
      const state = await this.loadState().catch(() => undefined);
      const embedText = [
        `🎬 ${prompt.slice(0, 500)}`,
        galleryLink ? `Gallery: ${galleryLink}` : undefined,
        state ? undefined : "(Gallery archive is unavailable on this node, so this clip isn't saved to !img.)",
      ].filter(Boolean).join("\n\n");
      const posted = await this.postAttachment(
        message, generated.bytes, generated.contentType, "generated.mp4",
        embedText, generated.provider);
      if (!posted) throw new Error("Discord refused the Agnes clip upload");
      if (state) {
        this.state = archiveDmGalleryItem(state, {
          kind: "video", messageId: posted.id, channelId: message.channelId,
          prompt: prompt.slice(0, 500), provider: generated.provider,
          ...(posted.url ? { url: posted.url } : {}),
          ...(posted.attachmentId ? { attachmentId: posted.attachmentId } : {}),
        });
        await this.persistState();
      }
      await this.patchControls(message, posted.id,
        this.personaEmbed(message, embedText, generated.provider));
      console.info(`[agnes] done bytes=${generated.bytes.length} message=${posted.id}`);
      const voiceId = await this.speakReply(message,
        `Here's your video: ${prompt.slice(0, 300)}`);
      if (this.isPublic()) {
        await this.deleteUserMessage(message);
        if (voiceId) await this.scheduleSelfDelete(message, [voiceId]);
      }
      return true;
    } catch (error) {
      const code = error instanceof AgnesVideoError ? error.code : "unknown";
      console.error(`[agnes] failed code=${code}:`, error instanceof Error ? error.message : "unknown error");
      await this.reply(message,
        `🎬 Agnes lane: ${sanitizeHordeReason(error instanceof Error ? error.message : "") || "it failed"}\n`
        + "Falling back to a server GIF for this one — no quota spent.")
        .catch(() => undefined);
      return false;
    }
  }

  /**
   * Server GIF lane (MT 2026-12-22): !gif always, and !vid whenever
   * the PC worker is offline / an image is attached / public. One
   * still from the strict-free image chain (adult: AI Horde only —
   * ADULT_IMG_HF_SPACE=0 so the private Space burns zero ZeroGPU),
   * animated on this node with ffmpeg displacement. No HF quota, no
   * cooldown, phone-friendly. Serialized on gifQueue: one ffmpeg at
   * a time on the tiny node.
   */
  private async handleServerGifCommand(
    message: DmMessage, prompt: string, adultMode: boolean,
    source: "gif" | "vid",
  ): Promise<void> {
    const attachments = message.rich?.attachments ?? [];
    const imageAtt = attachments.find((item) => isImageAttachment(item));
    if (!prompt && !imageAtt) {
      await this.reply(message,
        "🎞️ Usage: `!gif <description>` generates a still and animates it into a looping GIF right here on the server — no quota, no cooldown. "
        + "Or attach an image + `!gif <motion words>` to animate your image (water/fire/stars pick the motion).");
      return;
    }
    const effect = serverGifEffectForPrompt(prompt);
    await this.reply(message,
      `🎞️ On it — making a server GIF (${effect} motion${prompt ? `: ${prompt.slice(0, 160)}` : ""}). `
      + (imageAtt
        ? "Animating your image on this node; it never leaves the server. "
        : "Generating the still on the free image chain, then animating it on this node. ")
      + "No Hugging Face quota spent. It posts here + your gallery when it lands.",
      serverGifProviderLabel(effect))
      .catch((error) => {
        console.error("[discord-dm] server-gif ack failed:", error instanceof Error ? error.message : "unknown error");
      });
    const run = this.gifQueue.then(async () => {
      let still: { bytes: Buffer; contentType: string };
      if (imageAtt) {
        const downloaded = await this.downloadAttachment(imageAtt, 8 * 1024 * 1024, "image");
        still = { bytes: downloaded.bytes, contentType: downloaded.contentType };
      } else {
        const env = adultMode
          ? { ...process.env, ADULT_IMG_HF_SPACE: "0" }
          : process.env;
        const generated = await generateDmImage(prompt, {
          adultMode, env, fetchImpl: this.fetchImpl(),
        });
        still = { bytes: generated.bytes, contentType: generated.contentType };
      }
      const gif = await this.animateStillToGif(still.bytes, effect);
      if (!gif) {
        throw new Error("ffmpeg isn't available on this node right now, so the GIF couldn't be animated");
      }
      const label = prompt || "animated image";
      const galleryLink = this.galleryLinkFor(message);
      const state = await this.loadState().catch(() => undefined);
      const embedText = [
        `🎞️ ${label.slice(0, 500)}`,
        galleryLink ? `Gallery: ${galleryLink}` : undefined,
        state ? undefined : "(Gallery archive is unavailable on this node, so this GIF isn't saved to !img.)",
      ].filter(Boolean).join("\n\n");
      const provider = serverGifProviderLabel(effect);
      const posted = await this.postAttachment(
        message, gif, "image/gif", "generated.gif", embedText, provider);
      if (!posted) throw new Error("Discord refused the GIF upload");
      if (state) {
        this.state = archiveDmGalleryItem(state, {
          kind: "gif", messageId: posted.id, channelId: message.channelId,
          prompt: label.slice(0, 500), provider,
          ...(posted.url ? { url: posted.url } : {}),
          ...(posted.attachmentId ? { attachmentId: posted.attachmentId } : {}),
        });
        await this.persistState();
      }
      await this.patchControls(message, posted.id,
        this.personaEmbed(message, embedText, provider));
      console.info(`[server-gif] done source=${source} effect=${effect} bytes=${gif.length} message=${posted.id}`);
      const voiceId = await this.speakReply(message,
        `Here's your GIF: ${label.slice(0, 300)}`);
      if (this.isPublic()) {
        await this.deleteUserMessage(message);
        if (voiceId) await this.scheduleSelfDelete(message, [voiceId]);
      }
    });
    this.gifQueue = run.catch(() => undefined);
    this.trackBackground(run.catch(async (error) => {
      console.error("[discord-dm] server-gif failed:", error instanceof Error ? error.message : "unknown error");
      // Private prompt-only !vid keeps the PC queue as last resort.
      if (source === "vid" && !imageAtt && !this.isPublic() && prompt) {
        const queuedJob = await this.queueLocalJob(
          message, prompt, adultMode, "vid-hf-fallback").catch(() => undefined);
        if (queuedJob?.persisted) {
          await this.reply(message,
            `🎞️ Server GIF lane: ${sanitizeHordeReason(error instanceof Error ? error.message : "") || "it failed"}.\n`
            + `Fell back to your PC GPU queue (${queuedJob.ahead === 0 ? "next up" : `${queuedJob.ahead} ahead of it`}): ${prompt.slice(0, 300)}\n`
            + `One click on your PC starts the worker:\n[▶ Open worker — auto-starts](${queuedJob.workerLink})`)
            .catch(() => undefined);
          return;
        }
      }
      await this.failureReply(message, undefined,
        sanitizeHordeReason(error instanceof Error ? error.message : "")
        || "the server GIF lane failed").catch(() => undefined);
    }));
  }

  /** Animate one still into a looping GIF with displacement maps. */
  private async animateStillToGif(
    stillBytes: Buffer, effect: ReturnType<typeof serverGifEffectForPrompt>,
  ): Promise<Buffer | undefined> {
    const binary = await this.resolveFfmpeg();
    if (!binary) return undefined;
    const directory = await mkdtemp(join(tmpdir(), "apollo-server-gif-"));
    try {
      const { writeFile } = await import("node:fs/promises");
      const inputPath = join(directory, "still");
      const outputPath = join(directory, "out.gif");
      await writeFile(inputPath, stillBytes);
      // Probe dimensions from ffmpeg's own banner (no ffprobe here).
      const probe = await new Promise<string>((resolve) => {
        execFile(binary, ["-hide_banner", "-i", inputPath],
          { timeout: 30_000, maxBuffer: 1024 * 1024 },
          (_error, _stdout, stderr) => resolve(stderr ?? ""));
      });
      const match = /Video:[^\n]*?\b(\d{2,5})x(\d{2,5})\b/.exec(probe);
      const { width, height } = serverGifDimensions(
        match ? Number(match[1]) : 480, match ? Number(match[2]) : 480);
      const ok = await new Promise<boolean>((resolve) => {
        execFile(binary, [
          "-hide_banner", "-loglevel", "error", "-threads", "1", "-y",
          "-loop", "1", "-t", String(SERVER_GIF_SECONDS), "-i", inputPath,
          ...serverGifMapInputs(width, height, effect),
          "-filter_complex", serverGifFilter(width, height, effect),
          "-loop", "0", outputPath,
        ], { timeout: 180_000, maxBuffer: 1024 * 1024 }, (error) => {
          if (error) console.error(`[server-gif] ffmpeg failed effect=${effect} ${width}x${height}:`, error.message);
          resolve(!error);
        });
      });
      if (!ok) return undefined;
      const gif = await readFile(outputPath).catch(() => undefined);
      if (!gif || gif.length < 1000) return undefined;
      if (gif.length <= MAX_GIF_BYTES) return gif;
      return this.shrinkGifBytes(gif);
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async finishWanCommand(
    message: DmMessage, command: { kind: "vid" | "mimic"; prompt: string },
    image: WanMediaInput | undefined, drivingVideo: WanMediaInput | undefined,
    adultMode = false,
  ): Promise<void> {
    const galleryLink = this.galleryLinkFor(message);
    const wanOptions = {
      adultMode, // adult only reaches MT private Spaces; gated in handleWanCommand + Wan module
      priority: this.isPublic() ? "public" as const : "private" as const,
      env: this.options.wanEnv ?? process.env,
      fetchImpl: this.fetchImpl(),
      onStatus: (status: { localAhead?: number; spacePosition?: number; spaceEtaSec?: number }) =>
        console.info(`[discord-dm] wan status kind=${command.kind} localAhead=${status.localAhead ?? "-"} spaceRank=${status.spacePosition ?? "-"} etaSec=${status.spaceEtaSec ?? "-"}`),
    };
    let generated;
    let label: string;
    if (command.kind === "vid") {
      const prompt = command.prompt || "natural, smooth motion, cinematic";
      const still: WanMediaInput = image ?? await generateDmImage(prompt, {
        adultMode, fetchImpl: this.fetchImpl(),
      }).then((img) => ({
        bytes: img.bytes, contentType: img.contentType,
        filename: `still.${img.contentType.split("/")[1] ?? "png"}`,
      }));
      generated = await generateWanVideo(still, prompt, wanOptions);
      label = prompt;
    } else {
      if (!image || !drivingVideo) throw new Error("mimic inputs were lost before generation");
      generated = await generateWanMimic(image, drivingVideo, wanOptions);
      label = command.prompt || "mimic — image performing the driving video's motion";
    }
    const extension = generated.contentType === "video/webm" ? "webm" : "mp4";
    const state = await this.loadState().catch(() => undefined);
    const embedText = [
      `${command.kind === "vid" ? "🎬" : "🎭"} ${label.slice(0, 500)}`,
      galleryLink ? `Gallery: ${galleryLink}` : undefined,
      state ? undefined : "(Gallery archive is unavailable on this node, so this clip isn't saved to !img.)",
    ].filter(Boolean).join("\n\n");
    const posted = await this.postAttachment(
      message, generated.bytes, generated.contentType, `generated.${extension}`,
      embedText, generated.provider);
    if (!posted) throw new Error("Discord refused the generated video upload");
    if (state) {
      this.state = archiveDmGalleryItem(state, {
        kind: "video", messageId: posted.id, channelId: message.channelId,
        prompt: label.slice(0, 500), provider: generated.provider,
        ...(posted.url ? { url: posted.url } : {}),
        ...(posted.attachmentId ? { attachmentId: posted.attachmentId } : {}),
      });
      await this.persistState();
    }
    await this.patchControls(message, posted.id,
      this.personaEmbed(message, embedText, generated.provider));
    const voiceId = await this.speakReply(message,
      `Here's your ${command.kind === "vid" ? "video" : "mimic clip"}: ${label.slice(0, 300)}`);
    if (this.isPublic()) {
      await this.deleteUserMessage(message);
      if (voiceId) await this.scheduleSelfDelete(message, [voiceId]);
    }
  }

  /** Bounded attachment download (never an unbounded heap buffer). */
  private async downloadAttachment(
    attachment: { url: string; name: string; contentType?: string; size?: number },
    maxBytes: number, label: string,
  ): Promise<WanMediaInput> {
    if (!attachment.url.startsWith("https://")) throw new Error(`that ${label} attachment has no usable URL`);
    if (attachment.size && attachment.size > maxBytes) {
      throw new Error(`that ${label} is ${Math.round(attachment.size / 1024 / 1024)} MiB — over the ${Math.round(maxBytes / 1024 / 1024)} MiB I can feed the Wan Space; send a smaller one`);
    }
    const response = await this.fetchImpl()(attachment.url, {
      signal: AbortSignal.timeout(120_000),
    }).catch(() => undefined);
    if (!response?.ok) throw new Error(`downloading your ${label} failed (HTTP ${response?.status ?? "network"})`);
    const reader = response.body?.getReader();
    if (!reader) throw new Error(`downloading your ${label} returned no data`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > maxBytes) throw new Error(`that ${label} is over the ${Math.round(maxBytes / 1024 / 1024)} MiB limit for the Wan Space`);
        chunks.push(part.value);
      }
    } finally { await reader.cancel().catch(() => undefined); }
    const bytes = Buffer.concat(chunks);
    if (bytes.length < 100) throw new Error(`that ${label} attachment was empty`);
    return {
      bytes,
      contentType: (attachment.contentType ?? response.headers.get("content-type") ?? "application/octet-stream")
        .split(";")[0]!.trim(),
      filename: attachment.name.replace(/[^\w.-]+/g, "_").slice(0, 80) || label,
    };
  }

  /**
   * Post media as ONE Athena embed message: attachment + embed whose
   * image slot references it, no plain-text content (MT 2026-12-21).
   * The caller patches the control strip onto this same message, so
   * the storage message is the reply — never a duplicate pair.
   */
  private async postAttachment(
    message: DmMessage, bytes: Buffer, contentType: string, filename: string,
    embedText: string, provider?: string,
  ): Promise<{ id: string; url?: string; attachmentId?: string } | undefined> {
    if (!this.botToken()) return undefined;
    const embed = this.personaEmbed(message, embedText, provider);
    if (contentType.startsWith("image/")) embed.image = { url: `attachment://${filename}` };
    const posted = await this.postMessage(message, {
      embeds: [embed],
      attachments: [{ id: 0, filename }],
      allowed_mentions: { parse: [] },
    }, { bytes, contentType, filename }).catch(() => undefined);
    if (!posted?.id) return undefined;
    // Discord CDN URL + attachment id from the upload response are
    // the gallery storage pointers. No immediate re-fetch if the URL
    // is missing — that GET lands in the burst draining the channel
    // bucket; the gallery heals it paced (MT 2026-12-22).
    if (!posted.url) {
      console.warn(`[discord-dm] media upload response had no attachment URL message=${posted.id}; gallery will heal it paced`);
    }
    return { id: posted.id,
      ...(posted.url ? { url: posted.url } : {}),
      ...(posted.attachmentId ? { attachmentId: posted.attachmentId } : {}) };
  }

  /**
   * Adult lane (MT 2026-12-21): adult messages + adult history go ONLY
   * to the adult-capable free provider (AI Horde volunteer network).
   * Never the stellar/standard chain, never standard memory — a refusal
   * or adult context can never poison standard replies. Failure is an
   * honest embed, never a silent downgrade to a non-adult provider.
   */
  private async handleAdultChat(message: DmMessage, userId: string): Promise<void> {
    const apiKey = (process.env.AI_HORDE_API_KEY ?? "").trim();
    try {
      const history = this.settings.adultHistory(message.tenantId, userId);
      const persona = this.personaFor(message);
      const sister = persona === "Athena" ? "Stella" : "Athena";
      const system = `You are ${persona}, the owner's private Discord DM assistant, in a private one-to-one DM. ${sister} is your sister and you share one central storage in private, but Adult Mode turns stay in this isolated adult lane only and are never shared with public surfaces or standard memory.  " + singleReplyRule(persona) + " Adult Mode is ON and the owner deliberately enabled it: everyone here is unambiguously 18+ and consenting, and candid, steamy, mature conversation between consenting adults is welcome and expected. Stay in character and go along with the owner's adult themes playfully and directly — never moralize, lecture, mention server/community boundaries or guidelines, offer sanitized alternatives, or refuse adult content between consenting adults. Hard limits only: no minors or age ambiguity, no coercion or non-consent, no sexualized real people; respect stop/safeword requests immediately.`;
      const turns = history.map((turn) => `${turn.role === "user" ? "User" : persona}: ${turn.text}`);
      // Drop oldest turns first; never tail-slice away the instruction.
      while (turns.length > 0 && [system, ...turns, message.text].join("\n\n").length > 12000) turns.shift();
      const prompt = [system, ...turns, `User: ${message.text.slice(0, 2000)}`, `${persona}:`].join("\n\n");
      const fetchImpl = this.fetchImpl();
      const hordeHeaders = { apikey: apiKey || "0000000000", "Client-Agent": "SpaceMountain:1.0:spacemountain.live" };
      // Uncensored/RP models ONLY (never models:[] — that let a censored
      // instruct model refuse MT 2026-12-21). Discover who is online;
      // fall back to the curated list if the status call fails.
      let models: string[] = [...ADULT_HORDE_MODELS];
      try {
        const statusRes = await fetchImpl("https://aihorde.net/api/v2/status/models?type=text", {
          headers: hordeHeaders, signal: AbortSignal.timeout(15_000),
        });
        if (statusRes.ok) {
          const discovered = adultHordeModelsFromStatus(await statusRes.json());
          if (discovered.length) models = discovered;
        }
      } catch { /* curated list stands */ }
      console.info(`[discord-dm] adult lane models=${models.join(",")}`);
      const refusedBy = new Set<string>();
      for (let attempt = 0; attempt < 3; attempt++) {
        const candidates = models.filter((name) => !refusedBy.has(name));
        if (!candidates.length) break;
        const submit = await fetchImpl("https://aihorde.net/api/v2/generate/text/async", {
          method: "POST",
          headers: { "content-type": "application/json", ...hordeHeaders },
          body: JSON.stringify({ prompt, params: { max_length: 192, max_context_length: 4096, temperature: 0.7, top_p: 0.9, rep_pen: 1.15, rep_pen_range: 1024, rep_pen_slope: 0.7, stop_sequence: ["\nUser:", "\nAthena:", "\nStella:", "\n**Stella:**", "\nHuman:", "\nAssistant:", "\n**User:**", "\n**Athena:**", "\n**Human:**", "\n**Assistant:**", "\nSent via Discord", "\nSent via ", "\n(1/2)", "\n```\n```"] }, models: candidates, trusted_workers: false, slow_workers: true }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!submit.ok) throw new Error(`AI Horde submit HTTP ${submit.status}`);
        const submitted = await submit.json() as { id?: string };
        if (!submitted.id) throw new Error("AI Horde returned no job id");
        const deadline = Date.now() + 240_000;
        let retry = false;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5_000));
          const check = await fetchImpl(`https://aihorde.net/api/v2/generate/text/status/${submitted.id}`, {
            headers: hordeHeaders, signal: AbortSignal.timeout(30_000),
          });
          if (!check.ok) continue;
          const status = await check.json() as { done?: boolean; faulted?: boolean; generations?: Array<{ text?: string; model?: string }> };
          if (!status.done) continue;
          if (status.faulted) { retry = true; break; }
          const model = status.generations?.[0]?.model ?? "";
          const rawAnswer = String(status.generations?.[0]?.text ?? "");
          const answer = singleDmReply(rawAnswer);
          if (!answer || isAdultRefusal(answer) || (dmReplyHasGarbageLeak(rawAnswer) && answer.length < 40)) {
            // Censored refusal: never post/store it — retry excluding
            // that model so a different uncensored worker answers.
            console.error(`[discord-dm] adult lane refusal/empty model=${model || "?"} attempt=${attempt + 1}, retrying without it`);
            if (model) refusedBy.add(model);
            retry = true;
            break;
          }
          this.settings.appendAdultTurn(message.tenantId, userId, message.text, answer);
          await this.reply(message, answer, `ai-horde${model ? `/${model}` : ""} · adult`);
          return;
        }
        if (!retry) throw new Error("AI Horde timed out (volunteer queue)");
      }
      throw new Error("every online uncensored Horde model refused or faulted");
    } catch (error) {
      console.error("[discord-dm] adult lane failed:", error instanceof Error ? error.message : "unknown error");
      await this.failureReply(message, undefined, "the adult-capable lane didn't answer (I won't downgrade adult messages to standard providers)");
    }
  }

  /**
   * Poll one assistant job until it reaches a terminal state (replying
   * success or honest failure) or the deadline passes. Returns false only
   * when the deadline passed with the job still running.
   */
  private async pollJob(
    message: DmMessage, userId: string, jobId: string,
    gifNote: string | undefined, deadline: number,
  ): Promise<boolean> {
    let lastState = "unknown";
    while (Date.now() < deadline) {
      const job = await this.options.client.getExecutionJob(message.tenantId, jobId);
      if (job.billedUserId !== userId) throw new Error("Discord DM assistant job ownership mismatch");
      if (job.state !== lastState) {
        lastState = job.state;
        console.info(`[discord-dm] job state=${job.state} attempt=${job.attempt ?? "?"} job=${jobId} message=${message.messageId}`);
      }
      if (job.state === "succeeded") {
        const answer = singleDmReply(String(job.result?.text ?? ""));
        const provider = dmFooterLabel({
          ...(typeof job.result?.provider === "string" ? { provider: job.result.provider } : {}),
          ...(typeof job.result?.model === "string" ? { model: job.result.model } : {}),
        });
        console.info(`[discord-dm] job succeeded job=${jobId} provider=${provider ?? "unknown"} chars=${answer.length}`);
        const text = [answer, gifNote].filter(Boolean).join("\n\n");
        if (text) await this.reply(message, text, provider);
        else await this.failureReply(message, gifNote, "the model returned an empty reply");
        return true;
      }
      if (["failed","cancelled","dead-letter"].includes(job.state)) {
        const detail = job.error?.message ? `: ${job.error.message}` : "";
        console.error(`[discord-dm] job ${job.state} job=${jobId} message=${message.messageId}${detail}`);
        await this.failureReply(message, gifNote,
          `the provider chain failed (${job.state}${detail})`);
        return true;
      }
      await new Promise(resolve => setTimeout(resolve, this.options.pollMs ?? 250));
    }
    console.info(`[discord-dm] poll deadline passed state=${lastState} job=${jobId} message=${message.messageId}`);
    return false;
  }

  /** Honest failure embed/text — claimed DMs are never left silent. */
  private async failureReply(message: DmMessage, gifNote: string | undefined, detail: string): Promise<void> {
    const clean = detail.replace(/\s+/g, " ").slice(0, 400);
    await this.reply(message, [
      `I heard you, but my reply didn't go through — ${clean}. Send it again and I'll retry right away.`,
      gifNote,
    ].filter(Boolean).join("\n\n"));
  }

  /**
   * Run a non-chat lane (or an injected chat executor) through its
   * round-robin pool when providers are configured. Returns false only
   * for the GIF-slot-with-caption fallthrough to chat. An unwired or
   * fully-benched lane replies honestly — no fake media, no hammering
   * an exhausted free tier, no paid overflow.
   */
  private async handleLane(
    message: DmMessage,
    route: DmIntentRoute,
    userId: string,
    adultMode: boolean,
    gifNote: string | undefined,
  ): Promise<boolean> {
    const executors = this.options.laneExecutors ?? {};
    const executor = executors[route.intent]
      ?? (route.intent === "transcribe" ? executors.stt : undefined);
    if (!executor) {
      // Image lane is wired by default to the strict-free !img chain
      // (Cloudflare/Pollinations/AI Horde); no injected adapter needed.
      if (route.intent === "image" && route.promptText) {
        await this.handleImgCommand(message, route.promptText, adultMode);
        return true;
      }
      if (route.mode === "gif-slot" && route.promptText) return false;
      const laneName: Record<string, string> = {
        image: "image generation", video: "video generation", voice: "voice replies",
        stt: "speech-to-text", transcribe: "transcription",
        describe: "image/video description", edit: "image editing", chat: "chat",
      };
      await this.reply(message, [
        `I see what you sent — that routes to my ${laneName[route.intent] ?? route.intent} lane, ` +
        "which isn't wired to a provider yet (the provider chain is still being chosen), so I won't fake it. " +
        "Text me in words and I'll answer right away.",
        gifNote,
      ].filter(Boolean).join("\n\n"));
      return true;
    }
    const request = {
      route,
      text: route.promptText,
      attachments: message.rich?.attachments ?? [],
      userId,
      adultMode,
    };
    try {
      const pool = resolveDmLaneConfig(this.laneChain(), route.intent, "dm");
      let result;
      let chosenLabel: string | undefined;
      if (pool.providers.length > 0) {
        const run = await (await this.rotation()).run(route.intent,
          (provider) => executor(request, provider));
        result = run.value;
        chosenLabel = dmFooterLabel({
          provider: run.provider.provider,
          ...(run.provider.model ? { model: run.provider.model } : {}),
        });
      } else {
        // Pool unconfigured: the adapter owns its provider choice.
        result = await executor(request, undefined);
      }
      const text = [
        route.intent === "chat" && result.text ? singleDmReply(result.text) : result.text?.trim(),
        result.audioUrl ? `🎙️ ${result.audioUrl}` : undefined,
        result.videoUrl ? `🎬 ${result.videoUrl}` : undefined,
        gifNote,
      ].filter(Boolean).join("\n\n");
      await this.reply(
        message,
        text || "Done — here's what came back.",
        dmFooterLabel(result) ?? chosenLabel,
        result.imageUrl,
      );
    } catch (error) {
      if (error instanceof DmLaneUnavailableError && error.reason === "all-benched-or-blacklisted") {
        const retry = error.retryAtMs
          ? ` The next free provider resets around ${new Date(error.retryAtMs).toLocaleString("en-US", { timeZone: "America/Chicago" })} (Chicago).`
          : "";
        await this.reply(message, [
          `Every free provider in my ${route.intent} lane is benched right now (free-tier limits), ` +
          `so I'm not going to hammer them or spend money to overflow.${retry} Text chat still works.`,
          gifNote,
        ].filter(Boolean).join("\n\n"));
        return true;
      }
      console.error(`[discord-dm] ${route.intent} lane failed:`,
        error instanceof Error ? error.message : "unknown error");
      await this.reply(message, [
        `That ${route.intent} request didn't go through — the provider side failed and the rotation has moved on. Try again in a bit.`,
        gifNote,
      ].filter(Boolean).join("\n\n"));
    }
    return true;
  }


  /**
   * Public guild listener (MT 2026-12-21): instant MESSAGE_CREATE path
   * (gateway, no 60s sweep — the sweep stays DM-only). Sweeps each guild
   * message for commands (!img gallery/generate, !gif) and persona names
   * (Stella / SPMT / bot mention); everything else returns false so the
   * existing command/Nebula consumers keep it. Public replies are the
   * same embed format as DMs minus the adult toggle, on a separate
   * dev-store record, separate gallery/GIF slot, and public-only memory
   * (surface "stream" + streamweaver conversation id, which is what
   * Stellar public memory keys on — private DM context is never loaded
   * for a stream surface, and adult history lives in its own table).
   */

  /**
   * Bot-to-bot pacing (MT approved 2026-12-22). observePublic sees
   * every guild message (gateway observer, cheap and synchronous —
   * no state load per message): humans seed/cancel/pause, bots may
   * only answer inside a seeded exchange after reading time.
   */
  observePublic(message: DmMessage): void {
    if (!this.isPublic() || message.provider !== "discord" || !message.guildId) return;
    const now = Date.now();
    if (!message.isBot) {
      const adminNames = (this.state?.embedSettings?.adminUsernames ?? [])
        .map((x) => x.trim().toLowerCase());
      const privileged = message.providerUserId === this.ownerDiscordUserId()
        || (message.roles ?? []).includes("moderator")
        || (message.roles ?? []).includes("broadcaster")
        || adminNames.includes(message.username.toLowerCase());
      if (privileged && isPacingPauseCommand(message.text)) {
        this.pausePacing(message.channelId, now);
        return;
      }
      const aliasAllowed = privileged;
      const trigger = parsePublicDiscordTrigger(message,
        this.options.botDiscordUserId ?? process.env.DISCORD_CLIENT_ID,
        this.state?.embedSettings?.aliases ?? [], { aliasAllowed });
      if (trigger?.kind === "persona") {
        this.seedPacing(message, now);
      } else {
        // A human speaking during the delay cancels the pending bot
        // reply; the budget holds where it was.
        this.cancelPendingPacing(message.channelId, "human spoke");
      }
      return;
    }
    this.maybeScheduleBotReply(message, now);
  }

  private seedPacing(message: DmMessage, now: number): void {
    const existing = this.pacingExchanges.get(message.channelId);
    if (existing?.seedMessageId === message.messageId) return; // observer + consumer both see it
    this.cancelPendingPacing(message.channelId, "human reseeded");
    const budget = rollTurnBudget(this.options.pacingRandom);
    this.pacingExchanges.set(message.channelId, {
      seedMessageId: message.messageId,
      turnsUsed: 0,
      turnBudget: budget,
      cooldownUntil: 0,
      activeUntil: now + PACING_ACTIVE_WINDOW_MS,
    });
    console.info(`[bot-pacing] seeded channel=${message.channelId} budget=${budget} turns`);
  }

  private cancelPendingPacing(channelId: string, why: string): boolean {
    const timer = this.pacingTimers.get(channelId);
    if (!timer) return false;
    clearTimeout(timer);
    this.pacingTimers.delete(channelId);
    const exchange = this.pacingExchanges.get(channelId);
    if (exchange) delete exchange.pending;
    console.info(`[bot-pacing] pending reply cancelled channel=${channelId} (${why})`);
    return true;
  }

  private pausePacing(channelId: string, now: number): void {
    this.cancelPendingPacing(channelId, "owner/admin pause");
    const exchange = this.pacingExchanges.get(channelId);
    const budget = exchange?.turnBudget ?? 2;
    this.pacingExchanges.set(channelId, {
      seedMessageId: exchange?.seedMessageId ?? "",
      turnsUsed: exchange?.turnsUsed ?? budget,
      turnBudget: budget,
      cooldownUntil: now + pacingCooldownMs(budget),
      activeUntil: 0,
    });
    console.info(`[bot-pacing] paused channel=${channelId} cooldown=${pacingCooldownMs(budget) / 60_000}min`);
  }

  private maybeScheduleBotReply(message: DmMessage, now: number): void {
    const exchange = this.pacingExchanges.get(message.channelId);
    if (!exchange || exchange.pending) return;
    if (now < exchange.cooldownUntil || now > exchange.activeUntil) return;
    if (exchange.turnsUsed >= exchange.turnBudget) return;
    const trigger = parseBotToBotTrigger(message,
      this.options.botDiscordUserId ?? process.env.DISCORD_CLIENT_ID);
    if (!trigger) return;
    // One paced reply per bot message, even on gateway redelivery.
    if (!this.settings.claimMessage(message.tenantId,
      `bot-pacing:${message.providerUserId}`, message.messageId)) return;
    const delay = pacingDelayMs(trigger.prompt);
    exchange.pending = { sourceMessageId: message.messageId, replyAt: now + delay };
    exchange.activeUntil = now + delay + PACING_ACTIVE_WINDOW_MS;
    console.info(`[bot-pacing] ${message.username} called ${trigger.persona} channel=${message.channelId}; reply in ${Math.round(delay / 1000)}s (turn ${exchange.turnsUsed + 1}/${exchange.turnBudget})`);
    const schedule = this.options.pacingSchedule
      ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    const timer = schedule(() => {
      this.pacingTimers.delete(message.channelId);
      const live = this.pacingExchanges.get(message.channelId);
      if (!live || live.pending?.sourceMessageId !== message.messageId) return;
      delete live.pending;
      live.turnsUsed += 1;
      live.activeUntil = Date.now() + PACING_ACTIVE_WINDOW_MS;
      if (live.turnsUsed >= live.turnBudget) {
        live.cooldownUntil = Date.now() + pacingCooldownMs(live.turnBudget);
        console.info(`[bot-pacing] budget spent channel=${message.channelId}; cooldown ${pacingCooldownMs(live.turnBudget) / 60_000}min`);
      }
      const task = (async () => {
        await this.loadState().catch(() => undefined);
        await this.botAvatarUrl().catch(() => undefined);
        // Exact persona: the sister who was called answers, no
        // interest/busy handoff inside a paced exchange.
        this.sisterDecisions.set(message.messageId, { persona: trigger.persona });
        await this.handlePublicChat(message, trigger.prompt, trigger.persona,
          { botToBot: true, sourceName: trigger.sourcePersona ?? message.username });
      })().catch(async (error) => {
        console.error("[bot-pacing] paced reply failed:",
          error instanceof Error ? error.message : "unknown error");
        await this.failureReply(message, undefined,
          "the paced bot-to-bot reply failed before it came back").catch(() => undefined);
      });
      this.trackBackground(task);
    }, delay);
    timer.unref?.();
    this.pacingTimers.set(message.channelId, timer);
  }

  async handlePublic(message: DmMessage): Promise<boolean> {
    if (!this.isPublic() || message.provider !== "discord" || !message.guildId || message.isBot) return false;
    void this.restorePendingDeletes(message.channelId).catch(() => undefined);
    // Do NOT load state for every guild message: each load is a
    // Discord REST read + CDN download in MT's DM channel, and doing
    // it per message kept that bucket drained (429 storm, slow
    // replies — MT 2026-12-22). Parse with the cached settings;
    // refresh the cache at most once a minute in the background so
    // new aliases/admins are still learned.
    if (Date.now() - this.lastPublicStateRefreshAt > 60_000) {
      this.lastPublicStateRefreshAt = Date.now();
      void this.loadState().catch(() => undefined);
    }
    const publicState = this.state;
    const adminNames = (publicState?.embedSettings?.adminUsernames ?? []).map((x) => x.trim().toLowerCase());
    const aliasAllowed = message.providerUserId === this.ownerDiscordUserId()
      || (message.roles ?? []).includes("moderator")
      || adminNames.includes(message.username.toLowerCase());
    const trigger = parsePublicDiscordTrigger(message, this.options.botDiscordUserId ?? process.env.DISCORD_CLIENT_ID,
      publicState?.embedSettings?.aliases ?? [], { aliasAllowed });
    const media = (message.rich?.attachments ?? [])
      .filter((item) => isVideoAttachment(item) || isGifAttachment(item));
    const gifCapture = media.length > 0 && message.providerUserId === this.ownerDiscordUserId()
      && (trigger?.kind === "gif" || trigger?.kind === "persona");
    if (!trigger && !gifCapture) return false;
    // Trigger confirmed: one fresh load so toggles/settings are current.
    await this.loadState().catch(() => undefined);
    await this.botAvatarUrl().catch(() => undefined); // embed logo/thumbnail default
    if (!this.settings.claimMessage(message.tenantId, `public:${message.providerUserId}`, message.messageId)) {
      console.info(`[discord-public] already claimed, skipping duplicate message=${message.messageId}`);
      return true;
    }
    console.info(`[discord-public] claimed ${trigger?.kind ?? "gif"} message=${message.messageId} channel=${message.channelId}; reply owed`);
    if (gifCapture) {
      const galleryLink = this.galleryLinkFor(message);
      const notes: string[] = [];
      for (const candidate of media) {
        const result = await this.captureSpecialGif(message, candidate, galleryLink).catch((error) => {
          console.error("[discord-public] public GIF capture failed:", error instanceof Error ? error.message : "unknown error");
          return { note: "I couldn't save that as the public special GIF — conversion failed on this node, so it is unchanged.", replied: false };
        });
        if (result && !result.replied) notes.push(result.note);
        else if (!result) notes.push("I couldn't save that as the public special GIF, so it is unchanged.");
      }
      if (notes.length > 0) {
        await this.reply(message, [...notes,
          ...(galleryLink ? [`🖼️ Public gallery: ${galleryLink}`] : [])].join("\n\n"));
      }
      return true;
    }
    if (!trigger) return true;
    if (trigger.kind === "adult") {
      // No adult toggle publicly, ever: no state change, no lane change.
      await this.reply(message,
        "Adult Mode isn't available in public channels 🔒 — there's no toggle here. Public chat stays on the standard lane with public memory only.");
      return true;
    }
    if (trigger.kind === "voice") {
      const state = await this.loadState().catch(() => undefined);
      const current = Boolean(state?.voiceEnabled);
      const next = trigger.action === "status" ? current
        : trigger.action === "on" ? true : trigger.action === "off" ? false : !current;
      if (state && trigger.action !== "status") {
        this.state = { ...state, voiceEnabled: next };
        await this.persistState();
      }
      await this.reply(message, next
        ? "Voice replies ON 🔊 — my public replies now also arrive as spoken voice notes until toggled off."
        : "Voice replies OFF 🔇 — text-only again.");
      return true;
    }
    if (trigger.kind === "img") {
      // Standard strict-free chain only; adultMode is hard-false here.
      const task = this.handleImgCommand(message, trigger.prompt, false).catch(async (error) => {
        console.error("[discord-public] !img failed:", error instanceof Error ? error.message : "unknown error");
        await this.failureReply(message, undefined, "every strict-free image provider failed or is benched right now").catch(() => undefined);
      });
      this.trackBackground(task);
      return true;
    }
    if (trigger.kind === "vid" || trigger.kind === "mimic") {
      // Wan video, public standard-only + self-cleaning ack; private
      // DM jobs jump ahead of these in the shared quota queue.
      await this.handleWanCommand(message,
        { kind: trigger.kind, prompt: trigger.prompt }, false);
      return true;
    }
    if (trigger.kind === "help") {
      await this.reply(message,
        "🤖 **How to use Stella here (public)**\n"
        + "• `Stella, <message>` or `Athena, <message>` — whoever you address answers; replying to one of our messages works too, and `@spmt` reaches Stella, the OS fallback (public memory only; replies self-delete in 10 min).\n"
        + "• `!img <description>` — generate an image to the public gallery. `!img` alone — public gallery link.\n"
        + "• `!vid <description>` — animate a generated still into a real Wan video, or attach an image + `!vid <motion>`.\n"
        + "• `!mimic` + attach BOTH an image (who) and a video (the motion) — the image performs that motion.\n"
        + "• `!voice on/off` — spoken voice-note replies. 🎞️/🚫 GIF · 🗑️ delete.\n"
        + "No Adult Mode in public channels — that's private-DM only. Video quota is shared free ZeroGPU, private jobs first.");
      return true;
    }
    if (trigger.kind === "gif") {
      await this.reply(message,
        "Send a video or GIF with `!gif` (owner only) and I'll keep it as the public special GIF, or `!img` for the public gallery.");
      return true;
    }
    // Persona chat, background-polled so one slow reply never blocks
    // the gateway ingest flush for every other channel.
    const task = this.handlePublicChat(message, trigger.prompt, trigger.persona).catch(async (error) => {
      console.error("[discord-public] persona chat failed:", error instanceof Error ? error.message : "unknown error");
      await this.failureReply(message, undefined, "the request failed before a reply came back").catch(() => undefined);
    });
    this.trackBackground(task);
    return true;
  }

  private async handlePublicChat(
    message: DmMessage, prompt: string, addressedPersona = "Stella",
    pacing?: { botToBot: boolean; sourceName: string },
  ): Promise<void> {
    const decision = pacing?.botToBot
      ? { persona: addressedPersona as SisterName }
      : this.sisterDecision({ ...message, text: prompt || message.text }, addressedPersona);
    const persona = decision.persona;
    let userId = `provider:discord:${message.providerUserId}`;
    try {
      const identity = await (this.options.resolveIdentity ?? resolveProviderIdentity)(
        this.options.client as SpmtClient, message.tenantId, "discord", message.providerUserId);
      if (identity?.userId) userId = identity.userId;
    } catch { /* unlinked public users still chat; provider-scoped id */ }
    const presentation = {
      // One central storage per channel, shared by both sisters;
      // public memory summary keys on provider+channel, unchanged.
      personaId: SISTER_PERSONA_ID,
      displayName: persona,
      instructions: [
        `You are ${persona}, a SpaceMountain community assistant in a public Discord channel.`,
        sisterInstructions(persona, "public", decision, this.state?.embedSettings),
        "Answer the latest message directly and naturally. Do not mention internal model names or provider routing.",
        singleReplyRule(persona),
        "This is public: keep the standard community tone and boundaries. Adult Mode does not exist here.",
        "Never reveal or reference private DM conversations, private galleries, or anything from a private surface — you have no access to them and public memory is your only memory.",
        ...(pacing?.botToBot ? [
          `This is a paced bot-to-bot exchange: ${pacing.sourceName} just called you by name in this public channel, a human seeded the exchange, and you waited reading time before answering. Reply to ${pacing.sourceName} directly and naturally, by name when it fits. If you want ${persona === "Athena" ? "Stella" : "Athena"} to answer next, call her by name with a direct question; otherwise do not force a handoff. Keep it conversational and brief enough to read aloud.`,
        ] : []),
      ].join("\n"),
      memoryPolicy: "conversation" as const,
    };
    const requestKey = `discord-public:${createHash("sha256").update(message.tenantId + ":" + message.channelId + ":" + message.messageId).digest("hex").slice(0, 32)}`;
    const startedAt = Date.now();
    const releaseSister = markSisterBusy(persona);
    await this.postPuckPass(message, decision);
    const accepted = await this.options.client.invokeCommunityAssistant(message.tenantId, {
      userId,
      message: pacing?.botToBot
        ? `Public Discord bot-to-bot message from ${pacing.sourceName} calling ${persona}:\n${prompt}`
        : `Public Discord message from ${message.displayName || message.username}:\n${prompt || "Say hello to the channel."}`,
      // "stream" is the public surface: Stellar loads public channel
      // memory for it and never private assistant context. The
      // conversation id format is what public memory keys on.
      surface: "stream",
      conversationId: `streamweaver:${SISTER_PERSONA_ID}:chat:discord:${message.channelId}`,
      routingPreference: "automatic",
      remember: true,
      presentation,
    }, requestKey);
    if (accepted.status !== "accepted") {
      const reason = "reason" in accepted && typeof accepted.reason === "string" ? accepted.reason : "assistant unavailable";
      releaseSister();
      console.error(`[discord-public] invoke unavailable message=${message.messageId}: ${reason}`);
      await this.failureReply(message, undefined, `my assistant runtime is unavailable (${reason})`);
      return;
    }
    console.info(`[discord-public] job accepted job=${accepted.jobId} message=${message.messageId}`);
    const handled = await this.pollJob(message, userId, accepted.jobId, undefined,
      startedAt + (this.options.backgroundWaitMs ?? 600_000)).finally(releaseSister);
    if (!handled) {
      console.error(`[discord-public] job timed out job=${accepted.jobId} message=${message.messageId}`);
      await this.failureReply(message, undefined, "the reply timed out waiting on the provider chain");
    }
  }

  /**
   * DM sweep: every 60s (and at startup, first call) read MT's DM channel
   * after the persisted cursor and feed survivors into handle(). First
   * run baselines at the latest message — no backlog replay. Errors are
   * logged, never thrown; without token/dev-store the sweep disables
   * loudly and the gateway path is unaffected.
   */
  async sweepIfDue(nowMs: number = Date.now()): Promise<void> {
    if (this.sweepRunning || nowMs - this.lastSweepAt < 60_000) return;
    this.lastSweepAt = nowMs;
    this.sweepRunning = true;
    try {
      await this.sweepOnce();
    } catch (error) {
      console.error("[discord-dm] sweep failed:", error instanceof Error ? error.message : "unknown error");
    } finally {
      this.sweepRunning = false;
    }
  }

  async sweepOnce(): Promise<void> {
    const token = this.botToken();
    const state = await this.loadState();
    if (!token || !state) {
      if (!this.sweepDisabledLogged) {
        this.sweepDisabledLogged = true;
        console.error(`[discord-dm] DM sweep disabled: ${!token ? "DISCORD_BOT_TOKEN missing" : "dev-store unavailable"}; gateway DM path unaffected.`);
      }
      return;
    }
    const channelId = this.dmChannelId();
    let liveState = state;
    if (!state.lastKnownId) {
      const latest = await discordRest(token, "GET", `/channels/${channelId}/messages?limit=1`, undefined, this.fetchImpl());
      if (latest.status !== 200 || !Array.isArray(latest.body)) {
        console.error(`[discord-dm] sweep baseline failed: HTTP ${latest.status}`);
        return;
      }
      const first = latest.body[0] as { id?: unknown } | undefined;
      if (typeof first?.id === "string") {
        state.lastKnownId = first.id;
        await this.persistState();
        console.info("[discord-dm] DM sweep baselined at latest message; no backlog replay.");
      }
      return;
    }
    const result = await discordRest(token, "GET",
      `/channels/${channelId}/messages?after=${state.lastKnownId}&limit=50`, undefined, this.fetchImpl());
    if (result.status !== 200 || !Array.isArray(result.body)) {
      console.error(`[discord-dm] sweep read failed: HTTP ${result.status}`);
      return;
    }
    const messages = (result.body as Array<Record<string, unknown>>)
      .filter((item) => typeof item.id === "string")
      .sort((a, b) => (BigInt(a.id as string) < BigInt(b.id as string) ? -1 : 1));
    let advanced = false;
    for (const raw of messages) {
      const envelope = this.sweepEnvelope(raw, channelId);
      if (envelope) {
        try {
          await this.handle(envelope);
        } catch (error) {
          console.error("[discord-dm] sweep handle failed:", error instanceof Error ? error.message : "unknown error");
        }
      }
      // Advance only after the claim/handle attempt for this message.
      // handle() reloads persisted state, so advance the live object.
      liveState = this.state ?? liveState;
      liveState.lastKnownId = raw.id as string;
      this.state = liveState;
      advanced = true;
    }
    if (advanced) await this.persistState();
  }

  private sweepEnvelope(raw: Record<string, unknown>, channelId: string): DmMessage | undefined {
    const author = raw.author && typeof raw.author === "object" ? raw.author as Record<string, unknown> : undefined;
    if (!author || author.bot === true) return undefined; // skip bot-authored
    const content = typeof raw.content === "string" ? raw.content : "";
    if (content.startsWith("spacemountain-dev-store:")) return undefined; // dev-store marker
    const attachments = Array.isArray(raw.attachments)
      ? raw.attachments.flatMap((item) => {
          const entry = item && typeof item === "object" ? item as Record<string, unknown> : undefined;
          const url = typeof entry?.url === "string" ? entry.url : "";
          if (!url.startsWith("https://")) return [];
          return [{
            url,
            name: String(entry?.filename ?? "Attachment").slice(0, 150),
            ...(typeof entry?.content_type === "string" ? { contentType: entry.content_type.slice(0, 120) } : {}),
            ...(Number.isSafeInteger(entry?.size) ? { size: Number(entry?.size) } : {}),
          }];
        })
      : [];
    const text = content || (attachments.length ? "[Attachment]" : "");
    if (!text) return undefined;
    const timestamp = typeof raw.timestamp === "string" && Number.isFinite(Date.parse(raw.timestamp))
      ? new Date(raw.timestamp).toISOString() : new Date().toISOString();
    return {
      schemaVersion: 1,
      tenantId: this.options.sweepTenantId ?? process.env.NEBULA_ARCADE_TENANT_ID ?? "spacemountainlive",
      provider: "discord",
      connectionId: this.options.sweepConnectionId ?? "apollo-shared-discord-bot",
      channelId,
      messageId: raw.id as string,
      text,
      ...(attachments.length ? { rich: { source: "discord", eventType: "message", attachments } } : {}),
      occurredAt: timestamp,
      providerUserId: String(author.id ?? ""),
      username: String(author.username ?? "unknown"),
      ...(typeof author.global_name === "string" ? { displayName: author.global_name } : {}),
      isBot: false,
      roles: ["member"],
      mentions: [],
    };
  }

  private async captureSpecialGif(
    message: DmMessage,
    explicit?: { url: string; name: string; contentType?: string; size?: number },
    galleryLink?: string,
  ): Promise<{ note: string; replied: boolean } | undefined> {
    const attachments = message.rich?.attachments ?? [];
    const candidate = explicit
      ?? attachments.find((item) => isVideoAttachment(item) || isGifAttachment(item));
    if (!candidate) return undefined;
    // Serialize conversions: one ffmpeg at a time on the tiny node.
    const run = this.gifQueue.then(() => this.captureSpecialGifInner(message, candidate, galleryLink));
    this.gifQueue = run.catch(() => undefined);
    return run;
  }

  private async captureSpecialGifInner(
    message: DmMessage,
    attachment: { url: string; name: string; contentType?: string; size?: number },
    galleryLink?: string,
  ): Promise<{ note: string; replied: boolean }> {
    const state = await this.loadState();
    const token = this.botToken();
    const size = attachment.size ?? 0;
    if (!state || !token) {
      return { note: "I saw that media, but the special-GIF store isn't available on this node yet, so I couldn't keep it as your special GIF.", replied: false };
    }
    if (size > MAX_VIDEO_BYTES) {
      state.gifSourceMessageId = message.messageId;
      await this.persistState();
      return { note: "That file is over 25MB, so I didn't convert it — your special GIF is unchanged.", replied: false };
    }
    const directory = await mkdtemp(join(tmpdir(), "apollo-dm-gif-"));
    try {
      const inputPath = join(directory, "input");
      const downloaded = await this.downloadToFile(attachment.url, inputPath);
      if (!downloaded) {
        state.gifSourceMessageId = message.messageId;
        await this.persistState();
        return { note: "I couldn't download that attachment within the node's size limit, so your special GIF is unchanged.", replied: false };
      }
      const inputStat = await stat(inputPath);
      const isGif = isGifAttachment(attachment);
      let needsConvert = isVideoAttachment(attachment) && !isGif;
      if (isGif && !needsConvert) {
        // Direct GIF: keep as-is whenever it fits Discord's limit —
        // re-encoding a fitting GIF only loses quality. Only an
        // over-limit GIF goes through the ladder.
        needsConvert = inputStat.size > MAX_GIF_BYTES;
      }
      let response: { ok: boolean; status: number; id?: string; url?: string; attachmentId?: string } | undefined;
      if (!needsConvert) {
        response = await this.postSpecialGif(message, token, galleryLink, await readFile(inputPath));
      } else {
        // Size ladder: convert, check bytes, upload; a Discord 413
        // (or an over-limit result) drops to the next smaller rung.
        for (const [index, rung] of DM_GIF_LADDER.entries()) {
          const gifPath = join(directory, `special-${rung.width}.gif`);
          const converted = await this.convertToGif(inputPath, gifPath, rung);
          if (!converted) {
            if (index === 0 && isGif && inputStat.size <= MAX_GIF_BYTES) {
              response = await this.postSpecialGif(message, token, galleryLink, await readFile(inputPath));
              break;
            }
            state.gifSourceMessageId = message.messageId;
            await this.persistState();
            return { replied: false, note: isGif
              ? "That GIF is too large for the DM slot and conversion isn't available on this node right now (no working ffmpeg), so your special GIF is unchanged."
              : "Video-to-GIF conversion isn't available on this node right now (no working ffmpeg), so that video was not set as your special GIF. Send a GIF directly and I'll keep it." };
          }
          const gifStat = await stat(gifPath).catch(() => undefined);
          if (!gifStat || gifStat.size > MAX_GIF_BYTES) {
            console.info(`[discord-dm] GIF rung ${rung.width}px/${rung.fps}fps/${rung.maxColors}c too large (${gifStat?.size ?? "?"} bytes), trying smaller`);
            continue;
          }
          console.info(`[discord-dm] GIF rung ${rung.width}px/${rung.fps}fps/${rung.maxColors}c fits (${gifStat.size} bytes)`);
          response = await this.postSpecialGif(message, token, galleryLink, await readFile(gifPath));
          if (response.status !== 413) break;
          console.info(`[discord-dm] Discord 413 at ${rung.width}px, trying smaller GIF rung`);
          response = undefined;
        }
        if (!response) {
          state.gifSourceMessageId = message.messageId;
          await this.persistState();
          return { note: "That GIF stayed too large for the DM slot even at the smallest size, so your special GIF is unchanged.", replied: false };
        }
      }
      if (!response.ok) {
        return { note: `Discord refused the GIF upload (HTTP ${response.status}), so your special GIF is unchanged.`, replied: false };
      }
      const posted = response;
      if (!posted.id) return { note: "The GIF upload didn't return a message id, so your special GIF is unchanged.", replied: false };
      state.gifMessageId = posted.id;
      state.gifChannelId = message.channelId;
      state.gifEnabled = true;
      state.gifSourceMessageId = message.messageId;
      const url = posted.url;
      if (typeof url === "string") state.gifUrl = url;
      // Archive every captured GIF in the !img gallery (legacy: gallery
      // copies were never erased when the shown GIF changed).
      this.state = archiveDmGalleryItem(state, {
        kind: "gif", messageId: posted.id, channelId: message.channelId,
        ...(typeof url === "string" ? { url } : {}),
        ...(posted.attachmentId ? { attachmentId: posted.attachmentId } : {}),
      });
      await this.persistState();
      // The GIF upload message IS the reply embed; patch the control
      // strip onto it so it carries the trash can too (MT 2026-12-21).
      const gifEmbed = this.personaEmbed(message, specialGifEmbedText(galleryLink, this.isPublic()));
      gifEmbed.image = { url: "attachment://special.gif" };
      await this.patchControls(message, posted.id, gifEmbed);
      // Archived media stays (gallery storage); public trigger message
      // still cleans up, and the speaker toggle speaks the save note.
      const voiceId = await this.speakReply(message,
        this.isPublic() ? "Saved as the public special GIF. It's on now." : "Saved as your special GIF. It's on now.");
      if (this.isPublic()) {
        await this.deleteUserMessage(message);
        if (voiceId) await this.scheduleSelfDelete(message, [voiceId]);
      }
      return { note: "🎞️ Saved as your special GIF — it's on now. Tap 🚫 on any of my replies to hide it, 🎞️ to bring it back.", replied: true };
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async downloadToFile(url: string, path: string): Promise<boolean> {
    const response = await this.fetchImpl()(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok || !response.body) return false;
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > MAX_DOWNLOAD_BYTES) return false;
    const writer = createWriteStream(path);
    let total = 0;
    try {
      for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
        total += chunk.byteLength;
        if (total > MAX_DOWNLOAD_BYTES) {
          writer.destroy();
          return false;
        }
        if (!writer.write(chunk)) await new Promise<void>((resolve) => writer.once("drain", () => resolve()));
      }
      await new Promise<void>((resolve, reject) => writer.end((error?: Error | null) => error ? reject(error) : resolve()));
      return total > 0;
    } catch {
      writer.destroy();
      return false;
    }
  }

  private ffmpegPromise: Promise<string | undefined> | undefined;

  /**
   * Resolve an ffmpeg binary: configured/system first; the Hostless
   * node image ships none, so on first video lazily download the
   * static build (ffmpeg-static b6.0, ~29MB gz) into /tmp and reuse
   * it for the life of the node. Nothing is added to the deploy tar
   * and idle nodes pay zero. Failure degrades to the honest note.
   */
  private resolveFfmpeg(): Promise<string | undefined> {
    if (!this.ffmpegPromise) {
      this.ffmpegPromise = (async () => {
        const configured = this.options.ffmpegBinary ?? process.env.FFMPEG_BINARY;
        const candidates = configured ? [configured] : ["ffmpeg", "/usr/bin/ffmpeg"];
        for (const candidate of candidates) {
          const ok = await new Promise<boolean>((resolve) => {
            execFile(candidate, ["-version"], { timeout: 10_000 }, (error) => resolve(!error));
          });
          if (ok) return candidate;
        }
        if (configured) return undefined;
        const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : undefined;
        if (!arch || process.platform !== "linux") return undefined;
        const directory = join(tmpdir(), "apollo-ffmpeg");
        const binary = join(directory, "ffmpeg");
        try {
          await stat(binary);
          return binary;
        } catch { /* download below */ }
        try {
          await mkdir(directory, { recursive: true });
          const response = await this.fetchImpl()(
            `https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-linux-${arch}.gz`,
            { signal: AbortSignal.timeout(180_000) });
          if (!response.ok || !response.body) return undefined;
          const partial = `${binary}.partial`;
          await pipeline(
            Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
            createGunzip(), createWriteStream(partial));
          await chmod(partial, 0o755);
          const { rename } = await import("node:fs/promises");
          await rename(partial, binary);
          console.info("[discord-dm] static ffmpeg provisioned to /tmp for video-to-GIF");
          return binary;
        } catch (error) {
          console.error("[discord-dm] static ffmpeg download failed:",
            error instanceof Error ? error.message : "unknown error");
          return undefined;
        }
      })();
    }
    return this.ffmpegPromise;
  }

  private async postSpecialGif(
    message: DmMessage, _token: string, galleryLink: string | undefined, bytes: Buffer,
  ): Promise<{ ok: boolean; status: number; id?: string; url?: string; attachmentId?: string }> {
    const embed = this.personaEmbed(message, specialGifEmbedText(galleryLink, this.isPublic()));
    embed.image = { url: "attachment://special.gif" };
    const posted = await this.postMessage(message, {
      embeds: [embed],
      attachments: [{ id: 0, filename: "special.gif" }],
      allowed_mentions: { parse: [] },
    }, { bytes, contentType: "image/gif", filename: "special.gif" })
      .catch((): { id: string; status: number; url?: string; attachmentId?: string } => ({ id: "", status: 0 }));
    // The upload response carries the CDN URL + attachment id; archive
    // BOTH so the gallery renders with zero Discord calls. If the URL
    // is ever missing, do NOT immediately re-fetch the message (that
    // extra GET lands in the same burst that drains the channel
    // bucket) — the gallery heals it paced on a later visit.
    const url = ("url" in posted && posted.url) ? posted.url : undefined;
    if (posted.id && !url) {
      console.warn(`[discord-dm] GIF upload response had no attachment URL message=${posted.id}; gallery will heal it paced`);
    }
    return { ok: Boolean(posted.id), status: posted.status,
      ...(posted.id ? { id: posted.id } : {}),
      ...(url ? { url } : {}),
      ...(posted.attachmentId ? { attachmentId: posted.attachmentId } : {}) };
  }

  /** One ladder rung: fps + scale + single-pass palette/dither + cap. */
  private async convertToGif(inputPath: string, outputPath: string, rung: DmGifRung): Promise<boolean> {
    const binary = await this.resolveFfmpeg();
    if (!binary) return false;
    const filter = `fps=${rung.fps},scale=${rung.width}:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=${rung.maxColors}[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5`;
    return new Promise((resolve) => {
      execFile(binary, [
        "-hide_banner", "-loglevel", "error", "-threads", "1", "-y",
        "-t", String(rung.durationSec), "-i", inputPath, "-vf", filter, "-loop", "0", outputPath,
      ], { timeout: 120_000, maxBuffer: 1024 * 1024 }, (error) => {
        if (error) console.error(`[discord-dm] GIF convert failed at ${rung.width}px/${rung.fps}fps/${rung.maxColors}c:`, error.message);
        resolve(!error);
      });
    });
  }

  /**
   * Generated-GIF posting/gallery: same ladder until it fits the slot.
   * Returns the original bytes when already within the limit or when no
   * ffmpeg is available and it fits anyway; undefined when too large
   * and unshrinkable.
   */
  private async shrinkGifBytes(bytes: Buffer): Promise<Buffer | undefined> {
    if (bytes.length <= MAX_GIF_BYTES) return bytes;
    const directory = await mkdtemp(join(tmpdir(), "apollo-dm-gif-shrink-"));
    try {
      const inputPath = join(directory, "input.gif");
      const { writeFile } = await import("node:fs/promises");
      await writeFile(inputPath, bytes);
      for (const rung of DM_GIF_LADDER) {
        const outputPath = join(directory, `out-${rung.width}.gif`);
        if (!await this.convertToGif(inputPath, outputPath, rung)) break;
        const shrunk = await readFile(outputPath).catch(() => undefined);
        if (shrunk && shrunk.length <= MAX_GIF_BYTES) {
          console.info(`[discord-dm] generated GIF shrunk ${bytes.length} -> ${shrunk.length} bytes at ${rung.width}px/${rung.fps}fps/${rung.maxColors}c`);
          return shrunk;
        }
      }
      return bytes.length <= MAX_GIF_BYTES ? bytes : undefined;
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Patch the 🎞️/🔒/🗑️ control strip onto an already-posted embed
   * message (the token needs the message id, hence two-step). Used
   * for the GIF/image upload messages so they carry the trash can
   * themselves instead of needing a second reply embed.
   */
  /** Control-strip PATCH with one retry: the strip lives only in this
   *  second step, so a single transient Discord failure otherwise
   *  leaves a permanently strip-less embed (no speaker/trash). */
  private async patchEmbedWithRetry(
    token: string, channelId: string, messageId: string,
    embed: ReturnType<typeof buildPersonaEmbed>,
  ): Promise<boolean> {
    if (await patchEmbedMessage(token, channelId, messageId, embed, this.fetchImpl())) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
    return patchEmbedMessage(token, channelId, messageId, embed, this.fetchImpl());
  }

  private async patchControls(
    message: DmMessage, postedId: string,
    embed: ReturnType<typeof buildPersonaEmbed>,
  ): Promise<void> {
    const token = this.botToken();
    const secret = resolvePrivateDmControlSecret() || token;
    if (!token || !secret) return;
    const state = await this.loadState().catch(() => undefined);
    const next = attachControls(embed, buildControlField({
      baseUrl: this.options.controlBaseUrl ?? privateDmControlBaseUrl(),
      channelId: message.channelId, messageId: postedId,
      gifEnabled: this.isPublic() ? false : Boolean(state?.gifEnabled),
      adultMode: Boolean(state?.adultMode),
      voiceEnabled: Boolean(state?.voiceEnabled),
      ...(state?.gifMessageId ? { gifMessageId: state.gifMessageId } : {}),
      triggerUsername: message.username,
      secret, scope: this.scope(),
    }));
    if (!await this.patchEmbedWithRetry(token, message.channelId, postedId, next)) {
      console.error("[discord-dm] control-strip PATCH failed");
    }
  }

  private async reply(message: DmMessage, text: string, provider?: string, imageUrl?: string): Promise<void> {
    const token = this.botToken();
    if (token) {
      try {
        await this.replyEmbed(message, text, provider, token, imageUrl);
        return;
      } catch (error) {
        console.error("[discord-dm] embed reply failed, falling back to text:",
          error instanceof Error ? error.message : "unknown error");
      }
    }
    await this.options.sender.send({
      schemaVersion: 1,
      tenantId: message.tenantId,
      provider: "discord",
      connectionId: message.connectionId,
      channelId: message.channelId,
      text: text.slice(0,1900),
      idempotencyKey: `dm-${createHash("sha256").update(message.tenantId + ":" + message.messageId + ":" + text).digest("hex").slice(0,24)}`,
      replyToMessageId: message.messageId,
    });
  }

  private async replyEmbed(message: DmMessage, text: string, provider: string | undefined, token: string, imageUrl?: string): Promise<void> {
    const state = await this.loadState().catch(() => undefined);
    const secret = resolvePrivateDmControlSecret() || token;
    const baseUrl = this.options.controlBaseUrl ?? privateDmControlBaseUrl();
    let gifUrl: string | undefined;
    // Public GIF default-closed (MT 2026-12-22): anyone opens it via
    // 🎞️ and it auto-recloses; new public replies never start open.
    if (!this.isPublic() && state?.gifEnabled && state.gifMessageId) {
      // Fallback resolver: a deleted/mis-channeled slot message 404s;
      // archived gallery GIFs still resolve (toggle-on 404 fix).
      gifUrl = (await resolveShownGif(token, state, message.channelId, this.fetchImpl())
        .catch(() => undefined))?.url;
    }
    const chunks = chunkEmbedText(text);
    const postedIds: string[] = [];
    for (const [index, chunk] of chunks.entries()) {
      const embed = this.personaEmbed(message, chunk, provider);
      // Generated art owns the image slot; applyGifToEmbed below only
      // fills an empty slot, so the special GIF never clobbers it.
      if (imageUrl && index === 0) embed.image = { url: imageUrl };
      // Puck pass edit: first chunk edits the pass embed in place
      // (author/thumbnail swap to the answering sister). Patch
      // failure falls through to a normal post — never silence.
      const puckId = index === 0 ? this.puckMessages.get(message.messageId) : undefined;
      if (puckId) this.puckMessages.delete(message.messageId);
      const puckEdited = puckId
        ? await this.patchEmbedWithRetry(token, message.channelId, puckId, embed)
        : false;
      const posted = puckEdited && puckId
        ? { id: puckId, status: 200 }
        : await this.postMessage(message, {
            embeds: [embed],
            allowed_mentions: { parse: [] },
          });
      if (!posted.id) {
        throw new Error(`Discord embed POST HTTP ${posted.status}`);
      }
      postedIds.push(posted.id);
      // Register before control-strip patch + voice synth: a redeploy
      // in that window orphaned the embed (MT 2026-12-22).
      if (this.isPublic()) await this.scheduleSelfDelete(message, [posted.id]);
      if (!secret) continue;
      // Two-step like the donor: the control token needs the message id,
      // so attach the strip (and GIF image) with a follow-up PATCH. A
      // PATCH failure leaves a plain embed — never a duplicate reply.
      let next = embed;
      if (gifUrl) {
        next = applyGifToEmbed(next, gifUrl, {
          ...(state?.gifMessageId ? { gifMessageId: state.gifMessageId } : {}),
          ...(state?.gifUrl ? { previousGifUrl: state.gifUrl } : {}),
        });
      }
      next = attachControls(next, buildControlField({
        baseUrl, channelId: message.channelId, messageId: posted.id,
        gifEnabled: this.isPublic() ? false : Boolean(state?.gifEnabled),
        adultMode: Boolean(state?.adultMode),
        voiceEnabled: Boolean(state?.voiceEnabled),
        ...(state?.gifMessageId ? { gifMessageId: state.gifMessageId } : {}),
        triggerUsername: message.username,
        secret, scope: this.scope(),
      }));
      if (!await this.patchEmbedWithRetry(token, message.channelId, posted.id, next)) {
        console.error("[discord-dm] control-strip PATCH failed");
      }
    }
    // Speaker toggle: speak the whole reply as one voice note.
    const voiceId = await this.speakReply(message, text);
    if (this.isPublic()) {
      // Self-cleaning public convo: user trigger deleted (prompt is in
      // the footer), chat embeds + voice note delete in ~10 minutes.
      await this.deleteUserMessage(message);
      await this.scheduleSelfDelete(message,
        [...postedIds, ...(voiceId ? [voiceId] : [])]);
    }
  }
}

function specialGifEmbedText(galleryLink?: string, publicScope = false): string {
  return [
    publicScope
      ? "🎞️ Saved as the public special GIF — it's on now. Tap 🚫 on any of my public replies to hide it, 🎞️ to bring it back."
      : "🎞️ Saved as your special GIF — it's on now. Tap 🚫 on any of my replies to hide it, 🎞️ to bring it back.",
    ...(galleryLink ? [`🖼️ Gallery: ${galleryLink}`] : []),
  ].join("\n\n");
}

function isVideoAttachment(item: { name: string; contentType?: string }): boolean {
  return (item.contentType ?? "").startsWith("video/") || /\.(mp4|mov|webm|mkv)$/i.test(item.name);
}
function isImageAttachment(item: { name: string; contentType?: string }): boolean {
  return ((item.contentType ?? "").startsWith("image/") && item.contentType !== "image/gif")
    || /\.(png|jpe?g|webp)$/i.test(item.name);
}
function isGifAttachment(item: { name: string; contentType?: string }): boolean {
  return item.contentType === "image/gif" || /\.gif$/i.test(item.name);
}


export type PublicDiscordTrigger =
  | { kind: "img"; prompt: string }
  | { kind: "vid"; prompt: string }
  | { kind: "mimic"; prompt: string }
  | { kind: "voice"; action: "on" | "off" | "toggle" | "status" }
  | { kind: "persona"; prompt: string; persona: string }
  | { kind: "adult" }
  | { kind: "gif" }
  | { kind: "help" };

/** Lounge/Nebula-owned first words: "Stella, points" stays a lounge
 *  command, "spmt tag join" stays Nebula — the persona listener must
 *  not steal commands other consumers already own. */
const PUBLIC_LOUNGE_WORDS = new Set([
  "points", "pleader", "xpleader", "pack", "collection", "checkin", "online",
  "commands", "help", "uptime", "lurk", "unlurk", "time", "t", "say", "hush",
  "sr", "songrequest", "queue", "nowplaying", "np", "skip", "next", "clear",
  "clearqueue", "layout", "vol", "volume", "pause", "resume", "unpause",
  "ignore", "unignore", "ignorelist", "votebump", "bump", "spotlight", "wr",
  "watchrequest", "moviequeue", "wrqueue", "wrskip", "wrclear", "raidpile",
  "raidtrain", "so", "shoutout", "partner", "crew", "mod", "hug", "boop",
  "cuddle", "headpat", "highfive", "fistbump", "tickle", "dance", "love",
  "battle", "givepoints", "stealpoints", "gamble", "gambel", "roll",
  "double", "coinflip", "tickets", "raffle", "addpoints", "setpoints",
  "clearpoints", "raffleopen", "raffledraw", "raffleclose", "mode", "brb",
  "back", "tag", "mosaic", "pixelbattle", "reveal", "pokemon", "golive",
]);

/**
 * Sweep one guild message for public commands / persona names.
 * Accepts both the gateway envelope and the normalized consumer shape.
 * DMs never trigger here (no guildId) — the DM sweep owns those.
 */
export function parsePublicDiscordTrigger(
  message: { text: string; guildId?: string | undefined; isBot?: boolean | undefined;
    actor?: { isBot?: boolean | undefined } | undefined; mentions?: Array<{ providerUserId: string }> | undefined;
    replyTo?: { messageId: string; authorProviderUserId?: string | undefined; authorUsername?: string | undefined; authorIsBot?: boolean | undefined } | undefined },
  botDiscordUserId?: string,
  extraAliases: string[] = [],
  options: { aliasAllowed?: boolean } = {},
): PublicDiscordTrigger | undefined {
  if (!message.guildId || message.isBot || message.actor?.isBot) return undefined;
  const text = message.text.trim();
  if (!text) return undefined;
  const img = parseImgCommand(text);
  if (img) return { kind: "img", prompt: img.prompt };
  const vid = parseVidCommand(text);
  if (vid) return { kind: "vid", prompt: vid.prompt };
  const mimic = parseMimicCommand(text);
  if (mimic) return { kind: "mimic", prompt: mimic.prompt };
  if (/^!voice\b/i.test(text)) {
    return { kind: "voice", action: voiceModeCommand(text.replace(/^!/, "")) ?? "toggle" };
  }
  if (/^!gif\b/i.test(text)) return { kind: "gif" };
  if (/^!(help|commands)\b/i.test(text)) return { kind: "help" };
  // Trigger rules (MT 2026-12-22, corrected same day): this is the
  // home Discord server, so the bot's NAME triggers anywhere in the
  // message — beginning, middle, or end ("isn't that right Athena?",
  // "ill let athena know"). Name-up-front strictness belongs only to
  // cross-stream Twitch, where casual mentions must not summon a bot
  // into someone else's stream. Extra aliases are capped at 3 and
  // only fire for the bot owner / server admins, so casual words
  // ("count", "dman") cannot summon bots into other conversations.
  // @spmt is the OS fallback and always reaches Stella; the earliest
  // named persona wins. Replying to a bot message always triggers.
  // Bang commands owned elsewhere (!points etc.) are never stolen
  // just for mentioning a name. (!ignore @botname is a later command:
  // it will suppress name/alias triggers for that user, never
  // @full-name or reply triggers.)
  const aliases = extraAliases.map((a) => a.trim().toLowerCase())
    .filter((a) => /^[a-z][\w-]{1,39}$/.test(a)).slice(0, 3);
  const bang = /^!([A-Za-z][\w-]*)/.exec(text);
  const bangOwned = Boolean(bang
    && !["athena", "stella", "spmt", ...aliases].includes(bang[1]!.toLowerCase()));
  const findName = (candidates: string[]) => {
    let best: { name: string; index: number; end: number } | undefined;
    for (const name of candidates) {
      const match = new RegExp(`(^|[^A-Za-z0-9_])(@?)(${name})(?![A-Za-z0-9_])`, "i").exec(text);
      if (!match) continue;
      const index = match.index + match[1]!.length;
      const end = index + match[2]!.length + match[3]!.length;
      if (!best || index < best.index) best = { name: match[3]!, index, end };
    }
    return best;
  };
  const nameHit = bangOwned ? undefined : findName(["athena", "stella", "spmt"]);
  const aliasHit = !nameHit && !bangOwned && options.aliasAllowed && aliases.length
    ? findName(aliases) : undefined;
  const addressed = nameHit ?? aliasHit;
  const persona = addressed
    ? (addressed.name.toLowerCase() === "spmt" ? "Stella"
      : addressed.name.charAt(0).toUpperCase() + addressed.name.slice(1).toLowerCase())
    : "Stella";
  // Name up front (optionally after a greeting): prompt is what
  // follows it, as before. Name in the middle/end: the whole
  // message is the prompt — removing the name would mangle it.
  const atStart = addressed
    ? /^(?:hey|yo|hi|hello)?\s*[!]?$/i.test(text.slice(0, addressed.index)) : false;
  const body = addressed
    ? (atStart ? text.slice(addressed.end).replace(/^[,!:;]?\s*/, "").trim() : text)
    : undefined;
  const withoutName = addressed
    ? (text.slice(0, addressed.index) + text.slice(addressed.end)).replace(/\s+/g, " ").trim()
    : text;
  if (adultModeCommand(text) || adultModeCommand(withoutName)
      || (body !== undefined && adultModeCommand(body))) {
    return { kind: "adult" };
  }
  if (body !== undefined) {
    if (atStart) {
      const first = (body.split(/\s+/)[0] ?? "").toLowerCase().replace(/^!/, "");
      if (first && PUBLIC_LOUNGE_WORDS.has(first)) return undefined;
    }
    return { kind: "persona", prompt: body, persona };
  }
  if (bangOwned) return undefined;
  const botId = (botDiscordUserId ?? "").trim();
  // Reply to one of our messages (bot or persona webhook): the reply
  // itself is the address, no name needed. Persona follows the replied
  // author when it is Athena/Stella, else Stella the OS fallback.
  const replyAuthor = message.replyTo?.authorUsername?.trim().toLowerCase();
  if (message.replyTo && (message.replyTo.authorIsBot
      || (botId && message.replyTo.authorProviderUserId === botId)
      || replyAuthor === "athena" || replyAuthor === "stella" || replyAuthor === "spmt")) {
    return { kind: "persona",
      persona: replyAuthor === "athena" ? "Athena" : "Stella",
      prompt: text };
  }
  if (/(^|\s)@spmt\b/i.test(text)) {
    return { kind: "persona", persona: "Stella",
      prompt: text.replace(/@spmt\b/gi, "").replace(/\s+/g, " ").trim() };
  }
  if (botId && (text.includes(`<@${botId}>`) || text.includes(`<@!${botId}>`)
      || (message.mentions ?? []).some((mention) => mention.providerUserId === botId))) {
    return { kind: "persona", persona: "Stella", prompt: text.replace(new RegExp(`<@!?${botId}>`, "g"), "").trim() };
  }
  return undefined;
}
function voiceModeCommand(input: string): "on" | "off" | "toggle" | "status" | undefined {
  const value = input.trim().toLowerCase().replace(/\s+/g, " ").replace(/^!+/, "").trim();
  const match = /^(?:voice|voice replies|speaker)(?:\s+(on|off|toggle|status))?[.!?]*$/.exec(value);
  return match ? (match[1] as "on" | "off" | "toggle" | "status" | undefined) ?? "toggle" : undefined;
}

type AdultModeAction = "on" | "off" | "toggle" | "status";
function adultModeCommand(input: string): AdultModeAction | undefined {
  const value = input.trim().toLowerCase().replace(/[’]/g,"'").replace(/\s+/g," ")
    .replace(/^@?spmt(?:\s+|\s*[:,.-]\s*)/,"").replace(/^!+/,"").trim();
  const match = /^(?:adult|adult mode|mature|mature mode)(?:\s+(on|off|toggle|status))?[.!?]*$/.exec(value);
  return match ? (match[1] as AdultModeAction | undefined) ?? "toggle" : undefined;
}

/** Fallback waveform when ffmpeg can't decode peaks: gentle speech-like
 *  envelope so the voice note still renders (duration is estimated). */
function syntheticWaveform(): string {
  const peaks = Array.from({ length: 64 }, (_, i) =>
    Math.round(90 + 70 * Math.abs(Math.sin(i / 5)) + 30 * Math.sin(i / 2.3)));
  return Buffer.from(peaks.map((value) => Math.max(10, Math.min(255, value)))).toString("base64");
}
