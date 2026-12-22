#!/usr/bin/env node
/**
 * One-off full-server Discord orphan sweep (MT, 2026-12-22).
 *
 * Why this exists: the hourly in-process sweep only reads the newest
 * 100 messages of channels the public state already knows about.
 * Redeploy orphans older than that window (or in other channels)
 * need a deliberate, whole-guild pass.
 *
 * Safety shape:
 * - DRY RUN IS THE DEFAULT. Nothing is deleted unless mode=delete
 *   AND the exact confirmation phrase for the chosen scope is
 *   supplied.
 * - Scope "safe" (default) only ever deletes the two categories
 *   that are supposed to self-delete anyway: Athena/Stella persona
 *   embeds with no attachment, and our voice notes.
 * - Scope "all-bot" (MT, 2026-12-22: "delete anything sent by the
 *   bot spmt") widens that to every guild message authored by the
 *   SPMT bot itself or by an Athena/Stella/SPMT persona webhook,
 *   including old go-live announcements, calendars, and plain bot
 *   texts. Even in all-bot scope this tool never deletes pinned
 *   messages, messages younger than the self-clean grace window,
 *   or messages carrying a non-voice attachment, because bot media
 *   posts are gallery storage and deleting them would break the
 *   gallery items that point at their CDN URLs. Those exclusions
 *   are counted in the report so MT can decide on them separately.
 * - Guild channels and threads only. DMs are never scanned: they
 *   hold conversation history, the dev-store, and gallery records.
 * - Human messages, other bots, and other webhooks (allied/relay
 *   traffic) are counted in the dry-run report but never deleted.
 * - The same bot token serves production, so pacing is deliberately
 *   conservative: ~10 requests/second while scanning, bulk-delete
 *   batches for messages under 14 days, and one delete every
 *   1.5s for older messages (Discord refuses bulk delete over
 *   14 days, and old single deletes sit in a stricter bucket).
 *   Rate-limit headers and 429 retry_after are always honoured.
 * - No message content is printed or stored. The report carries
 *   counts, channel names, timestamps, and embed author/title
 *   samples only.
 */
import fs from "node:fs";

export const CONFIRM_PHRASE = "DELETE SAFE ORPHANS";
export const CONFIRM_PHRASE_ALL_BOT = "DELETE ALL SPMT BOT MESSAGES";
export const SCOPES = new Set(["safe", "all-bot"]);
export const confirmPhraseForScope = (scope) =>
  scope === "all-bot" ? CONFIRM_PHRASE_ALL_BOT : CONFIRM_PHRASE;
export const SELF_CLEAN_GRACE_MS = 12 * 60_000; // 10m window + 2m grace
export const BULK_DELETE_MAX_AGE_MS = 14 * 24 * 3600_000;

const MESSAGE_CHANNEL_TYPES = new Set([0, 5, 2, 13]); // text, announcement, voice, stage
const THREAD_TYPES = new Set([10, 11, 12]);
const THREAD_PARENT_TYPES = new Set([0, 5, 15, 16]); // text, announcement, forum, media

export function classifyMessage(raw, { botId, cutoffMs, nowMs }) {
  const at = typeof raw?.timestamp === "string" ? Date.parse(raw.timestamp) : NaN;
  if (!raw?.id || !Number.isFinite(at)) {
    return { category: "unreadable", at, source: "unknown", pinned: false, mediaAttachment: false };
  }
  const author = raw.author ?? {};
  const attachments = Array.isArray(raw.attachments) ? raw.attachments : [];
  const embeds = Array.isArray(raw.embeds) ? raw.embeds : [];
  const isBotAuthor = Boolean(botId) && author.id === botId;
  const isWebhook = Boolean(raw.webhook_id);
  const personaName = /^(Athena|Stella|SPMT)\b/i.test(author.username ?? "");
  const oursPersona = isBotAuthor || (isWebhook && personaName);
  const source = isBotAuthor
    ? "bot"
    : isWebhook && personaName
      ? "persona-webhook"
      : isWebhook
        ? "webhook"
        : author.bot === true
          ? "other-bot"
          : "human";
  const pinned = raw.pinned === true;
  // A non-voice attachment on one of our posts is gallery/media
  // storage, not an orphan; all-bot scope still keeps those.
  // Exception (MT, 2026-12-22): walk-on shoutout .txt files are not
  // gallery media and delete in all-bot scope like plain bot posts.
  const mediaAttachment = attachments.some((item) =>
    !/^voice-(message|reply)\./.test(item?.filename ?? "") &&
    !/^walk-on-shoutout-.*\.txt$/i.test(item?.filename ?? ""));
  const base = { at, source, pinned, mediaAttachment };

  if (at < cutoffMs) return { category: "before-cutoff", ...base };
  if (at > nowMs - SELF_CLEAN_GRACE_MS) return { category: "too-fresh", ...base };

  const personaEmbed = attachments.length === 0 && embeds.some((embed) =>
    /^(Athena|Stella)\b/.test(embed?.author?.name ?? ""));
  const voiceNote = attachments.length > 0 && attachments.every((item) =>
    /^voice-(message|reply)\./.test(item?.filename ?? ""));

  if (oursPersona && !pinned && personaEmbed) {
    return { category: "safe-persona-embed", ...base };
  }
  if (oursPersona && !pinned && voiceNote) {
    return { category: "safe-voice-note", ...base };
  }
  if (oursPersona) {
    return { category: pinned ? "bot-pinned" : "bot-other", ...base };
  }
  if (isWebhook) return { category: "webhook-other", ...base };
  if (author.bot === true) return { category: "other-bot", ...base };
  return { category: "human", ...base };
}

export const isSafeCategory = (category) =>
  category === "safe-persona-embed" || category === "safe-voice-note";

export const isOurs = (classification) =>
  classification?.source === "bot" || classification?.source === "persona-webhook";

/**
 * Whether a classified message may be deleted in the given scope.
 * Pinned, too-fresh, before-cutoff, and non-voice media attachments
 * are kept in every scope; see the header for why.
 */
export function isDeletable(classification, scope = "safe") {
  if (!classification || classification.pinned) return false;
  if (classification.category === "too-fresh" ||
      classification.category === "before-cutoff" ||
      classification.category === "unreadable") return false;
  if (scope === "all-bot") {
    return isOurs(classification) && !classification.mediaAttachment;
  }
  return isSafeCategory(classification.category);
}

/**
 * Duration estimate from a dry-run count. Scan pages are 100
 * messages per request. Delete: recent (<14d) goes in bulk
 * batches of up to 100 per channel; older is one request each at
 * a conservative 1.5-2s apiece (shared old-delete bucket).
 */
export function estimateDurations({ pages = 0, safeRecent = 0, safeOld = 0, bulkBatches = 0 }) {
  const scanSeconds = { fast: pages / 10, slow: pages / 5 };
  const batches = bulkBatches || Math.ceil(safeRecent / 100);
  const deleteSeconds = {
    fast: batches * 0.5 + safeOld * 1.5,
    slow: batches * 1.5 + safeOld * 2.0,
  };
  return {
    scanSeconds,
    deleteSeconds,
    totalSeconds: {
      fast: scanSeconds.fast + deleteSeconds.fast,
      slow: scanSeconds.slow + deleteSeconds.slow,
    },
  };
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return "unknown";
  if (seconds < 90) return `${Math.ceil(seconds)}s`;
  if (seconds < 5400) return `${Math.ceil(seconds / 60)}m`;
  return `${(seconds / 3600).toFixed(1)}h`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class DiscordClient {
  constructor(token, { fetchImpl = fetch, paceMs = 100 } = {}) {
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.paceMs = paceMs;
    this.nextAt = 0;
    this.requests = 0;
    this.rateLimited = 0;
  }

  async pace() {
    const now = Date.now();
    const wait = Math.max(0, this.nextAt - now);
    this.nextAt = Math.max(now, this.nextAt) + this.paceMs;
    if (wait > 0) await sleep(wait);
  }

  async request(method, path, body) {
    for (let attempt = 0; attempt < 9; attempt++) {
      await this.pace();
      this.requests++;
      let response;
      try {
        response = await this.fetchImpl(`https://discord.com/api/v10${path}`, {
          method,
          headers: {
            authorization: `Bot ${this.token}`,
            "user-agent": "DiscordBot (https://spacemountain.live, 1.0)",
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(30_000),
        });
      } catch {
        await sleep(Math.min(30_000, 1000 * 2 ** attempt));
        continue;
      }
      const text = await response.text().catch(() => "");
      let parsed = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
      if (response.status === 429) {
        this.rateLimited++;
        const retryAfter = Number(parsed?.retry_after ?? response.headers.get("retry-after") ?? 1);
        await sleep(Math.min(120_000, Math.max(250, retryAfter * 1000 + 100)));
        continue;
      }
      if (response.status >= 500 && attempt < 4) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      // Pre-empt the next 429 when Discord says the bucket is empty.
      const remaining = response.headers.get("x-ratelimit-remaining");
      const resetAfter = Number(response.headers.get("x-ratelimit-reset-after") ?? 0);
      if (remaining === "0" && resetAfter > 0) {
        this.nextAt = Math.max(this.nextAt, Date.now() + resetAfter * 1000);
      }
      return { status: response.status, body: parsed };
    }
    return { status: 0, body: null };
  }
}

export async function scanChannel(client, channel, { botId, cutoffMs, nowMs, deadlineMs, scope = "safe" }) {
  const stats = {
    channelId: channel.id,
    name: channel.name ?? channel.id,
    type: channel.type,
    parentId: channel.parent_id ?? null,
    pages: 0,
    scanned: 0,
    categories: {},
    // Deletable in the chosen scope (named "safe" for report compat).
    safe: [],
    // Our own messages this tool keeps even in all-bot scope.
    excludedOurs: { pinned: 0, mediaAttachment: 0, tooFresh: 0 },
    oursBySource: { bot: 0, "persona-webhook": 0 },
    samples: [],
    error: null,
    complete: false,
    oldestAt: null,
    newestAt: null,
  };
  let before;
  for (;;) {
    if (Date.now() > deadlineMs) { stats.error = "deadline"; return stats; }
    const query = before ? `?limit=100&before=${before}` : "?limit=100";
    const listed = await client.request("GET", `/channels/${channel.id}/messages${query}`);
    if (listed.status !== 200 || !Array.isArray(listed.body)) {
      stats.error = `HTTP ${listed.status}`;
      return stats;
    }
    stats.pages++;
    const batch = listed.body;
    if (batch.length === 0) { stats.complete = true; return stats; }
    let reachedCutoff = false;
    for (const raw of batch) {
      const classification = classifyMessage(raw, { botId, cutoffMs, nowMs });
      const { category, at } = classification;
      if (category === "before-cutoff") { reachedCutoff = true; continue; }
      stats.scanned++;
      stats.categories[category] = (stats.categories[category] ?? 0) + 1;
      if (Number.isFinite(at)) {
        stats.oldestAt = stats.oldestAt === null ? at : Math.min(stats.oldestAt, at);
        stats.newestAt = stats.newestAt === null ? at : Math.max(stats.newestAt, at);
      }
      if (isOurs(classification)) {
        stats.oursBySource[classification.source]++;
        if (classification.pinned) stats.excludedOurs.pinned++;
        else if (category === "too-fresh") stats.excludedOurs.tooFresh++;
        else if (classification.mediaAttachment) stats.excludedOurs.mediaAttachment++;
      }
      if (isDeletable(classification, scope)) {
        stats.safe.push({
          channelId: channel.id, messageId: raw.id, at, category,
          source: classification.source,
        });
      }
      // Sample our own messages more deeply so a dry run shows what
      // all-bot scope would actually remove, channel by channel.
      const sampleCap = isOurs(classification) ? 10 : 3;
      if (category !== "human" && stats.samples.length < sampleCap) {
        const embed = Array.isArray(raw.embeds) ? raw.embeds[0] : undefined;
        stats.samples.push({
          category,
          source: classification.source,
          at: new Date(at).toISOString(),
          embedAuthor: String(embed?.author?.name ?? "").slice(0, 60) || null,
          embedTitle: String(embed?.title ?? "").slice(0, 80) || null,
          attachments: (Array.isArray(raw.attachments) ? raw.attachments : [])
            .map((item) => String(item?.filename ?? "").slice(0, 60)),
          pinned: raw.pinned === true,
        });
      }
    }
    const oldest = batch[batch.length - 1];
    const oldestAt = Date.parse(oldest?.timestamp ?? "");
    if (reachedCutoff || (Number.isFinite(oldestAt) && oldestAt < cutoffMs) || batch.length < 100) {
      stats.complete = true;
      return stats;
    }
    before = oldest.id;
  }
}

async function listArchivedThreads(client, parent, kind, cutoffMs, deadlineMs) {
  const threads = [];
  let before;
  for (;;) {
    if (Date.now() > deadlineMs) break;
    const query = before
      ? `?limit=100&before=${encodeURIComponent(before)}`
      : "?limit=100";
    const listed = await client.request(
      "GET", `/channels/${parent.id}/threads/archived/${kind}${query}`);
    if (listed.status !== 200 || !Array.isArray(listed.body?.threads)) break;
    const batch = listed.body.threads;
    threads.push(...batch);
    const last = batch[batch.length - 1];
    const archivedAt = Date.parse(last?.thread_metadata?.archive_timestamp ?? "");
    if (!listed.body.has_more || batch.length === 0 ||
        (Number.isFinite(archivedAt) && archivedAt < cutoffMs)) break;
    before = last.thread_metadata.archive_timestamp;
  }
  return threads;
}

export async function listGuildChannels(client, guildId, cutoffMs, deadlineMs) {
  const channelsRes = await client.request("GET", `/guilds/${guildId}/channels`);
  if (channelsRes.status !== 200 || !Array.isArray(channelsRes.body)) {
    throw new Error(`list guild channels failed: HTTP ${channelsRes.status}`);
  }
  const all = channelsRes.body;
  const byId = new Map(all.map((channel) => [channel.id, channel]));
  const active = await client.request("GET", `/guilds/${guildId}/threads/active`);
  if (active.status === 200 && Array.isArray(active.body?.threads)) {
    for (const thread of active.body.threads) byId.set(thread.id, thread);
  }
  for (const parent of all.filter((channel) => THREAD_PARENT_TYPES.has(channel.type))) {
    for (const kind of ["public", "private"]) {
      const archived = await listArchivedThreads(client, parent, kind, cutoffMs, deadlineMs);
      for (const thread of archived) byId.set(thread.id, thread);
    }
  }
  return [...byId.values()].filter((channel) =>
    MESSAGE_CHANNEL_TYPES.has(channel.type) || THREAD_TYPES.has(channel.type));
}

export async function deleteSafe(client, safe, {
  nowMs, maxDeletes, deadlineMs, channelMeta = new Map(),
  oldSleepMs = 1500, fallbackSleepMs = 500,
}) {
  const byChannel = new Map();
  for (const item of safe.slice(0, maxDeletes)) {
    if (!byChannel.has(item.channelId)) byChannel.set(item.channelId, []);
    byChannel.get(item.channelId).push(item);
  }
  let deleted = 0;
  let failed = 0;
  let bulkBatches = 0;
  const failedByChannel = {};
  const failureStatuses = {};
  const noteFailure = (channelId, status) => {
    failed++;
    failedByChannel[channelId] = (failedByChannel[channelId] ?? 0) + 1;
    failureStatuses[status] = (failureStatuses[status] ?? 0) + 1;
  };
  const bulkCutoff = nowMs - BULK_DELETE_MAX_AGE_MS + 3600_000; // 1h safety margin
  for (const [channelId, items] of byChannel) {
    // Archived threads are read-only: Discord refuses deletes in
    // them (the 2026-12-22 all-bot run left 30 bot messages in two
    // archived threads for exactly this reason). Unarchive a thread
    // only for the delete, then restore its archived/locked state.
    let restoreThread = null;
    if (THREAD_TYPES.has(channelMeta.get(channelId)?.type)) {
      const info = await client.request("GET", `/channels/${channelId}`);
      const meta = info.body?.thread_metadata;
      if (info.status === 200 && meta && (meta.archived === true || meta.locked === true)) {
        const opened = await client.request("PATCH", `/channels/${channelId}`,
          { archived: false, locked: false });
        if (opened.status === 200) {
          restoreThread = { archived: meta.archived === true, locked: meta.locked === true };
        }
      }
    }
    try {
      const recent = items.filter((item) => item.at > bulkCutoff);
      const old = items.filter((item) => item.at <= bulkCutoff);
      for (let i = 0; i < recent.length; i += 100) {
        if (Date.now() > deadlineMs) {
          return { deleted, failed, bulkBatches, failedByChannel, failureStatuses, incomplete: true };
        }
        const chunk = recent.slice(i, i + 100);
        if (chunk.length === 1) {
          const res = await client.request(
            "DELETE", `/channels/${channelId}/messages/${chunk[0].messageId}`);
          if (res.status === 204 || res.status === 404) deleted++;
          else noteFailure(channelId, res.status);
          continue;
        }
        bulkBatches++;
        const res = await client.request(
          "POST", `/channels/${channelId}/messages/bulk-delete`,
          { messages: chunk.map((item) => item.messageId) });
        if (res.status === 204) deleted += chunk.length;
        else {
          // Fall back to single deletes for this chunk only.
          for (const item of chunk) {
            const single = await client.request(
              "DELETE", `/channels/${channelId}/messages/${item.messageId}`);
            if (single.status === 204 || single.status === 404) deleted++;
            else noteFailure(channelId, single.status);
            await sleep(fallbackSleepMs);
          }
        }
      }
      for (const item of old) {
        if (Date.now() > deadlineMs) {
          return { deleted, failed, bulkBatches, failedByChannel, failureStatuses, incomplete: true };
        }
        const res = await client.request(
          "DELETE", `/channels/${channelId}/messages/${item.messageId}`);
        if (res.status === 204 || res.status === 404) deleted++;
        else noteFailure(channelId, res.status);
        // Old deletes share a stricter bucket; stay under it.
        await sleep(oldSleepMs);
      }
    } finally {
      if (restoreThread) {
        // Re-locking requires archived first in one patch is not
        // accepted everywhere; restore archived, then locked.
        await client.request("PATCH", `/channels/${channelId}`,
          { archived: restoreThread.archived });
        if (restoreThread.locked) {
          await client.request("PATCH", `/channels/${channelId}`,
            { archived: true, locked: true });
        }
      }
    }
  }
  return { deleted, failed, bulkBatches, failedByChannel, failureStatuses, incomplete: false };
}

function argValue(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

async function main() {
  const token = (process.env.DISCORD_BOT_TOKEN ?? "").trim();
  if (!token) { console.error("DISCORD_BOT_TOKEN is empty"); process.exit(1); }
  const guildId = argValue("guild", process.env.SWEEP_GUILD_ID ?? "");
  const months = Math.max(0.1, Number(argValue("months", process.env.SWEEP_MONTHS ?? "6")) || 6);
  const mode = argValue("mode", process.env.SWEEP_MODE ?? "dry-run");
  const scope = argValue("scope", process.env.SWEEP_SCOPE ?? "safe");
  const confirm = process.env.SWEEP_CONFIRM ?? "";
  const maxMinutes = Math.max(5, Number(process.env.SWEEP_MAX_MINUTES ?? "330") || 330);
  const maxDeletes = Math.max(0, Number(process.env.SWEEP_MAX_DELETES ?? "100000") || 100000);
  if (!SCOPES.has(scope)) {
    console.error(`unknown scope "${scope}" (expected safe or all-bot)`);
    process.exit(1);
  }
  if (mode === "delete" && confirm !== confirmPhraseForScope(scope)) {
    console.error(`delete mode scope=${scope} requires SWEEP_CONFIRM="${confirmPhraseForScope(scope)}"`);
    process.exit(1);
  }
  const nowMs = Date.now();
  const cutoffMs = nowMs - months * 30.44 * 24 * 3600_000;
  const deadlineMs = nowMs + maxMinutes * 60_000;
  const client = new DiscordClient(token);

  const me = await client.request("GET", "/users/@me");
  const botId = me.body?.id;
  if (me.status !== 200 || !botId) {
    console.error(`bot identity check failed: HTTP ${me.status}`);
    process.exit(1);
  }
  const guilds = await client.request("GET", "/users/@me/guilds");
  const guildList = Array.isArray(guilds.body) ? guilds.body : [];
  console.log(`bot=${me.body.username} guilds=${guildList.map((g) => `${g.name} (${g.id})`).join(", ")}`);
  const targetGuild = guildId || (guildList.length === 1 ? guildList[0].id : "");
  if (!targetGuild) {
    console.error("set SWEEP_GUILD_ID (bot is in more than one guild)");
    process.exit(1);
  }
  const guildName = guildList.find((g) => g.id === targetGuild)?.name ?? targetGuild;
  console.log(`sweep guild=${guildName} months=${months} mode=${mode} scope=${scope} cutoff=${new Date(cutoffMs).toISOString()}`);

  const channels = await listGuildChannels(client, targetGuild, cutoffMs, deadlineMs);
  console.log(`message channels+threads=${channels.length}`);

  const results = [];
  let cursor = 0;
  const workers = Array.from({ length: 4 }, async () => {
    while (cursor < channels.length) {
      const channel = channels[cursor++];
      const stats = await scanChannel(client, channel, { botId, cutoffMs, nowMs, deadlineMs, scope });
      results.push(stats);
      const safeCount = stats.safe.length;
      console.log(
        `#${stats.name} type=${stats.type} pages=${stats.pages} scanned=${stats.scanned} ` +
        `deletable=${safeCount} bot-other=${stats.categories["bot-other"] ?? 0} ` +
        `excludedOurs=${JSON.stringify(stats.excludedOurs)} ` +
        `${stats.complete ? "complete" : `INCOMPLETE ${stats.error ?? ""}`}`);
    }
  });
  await Promise.all(workers);

  const totals = {
    scanned: 0, pages: 0, categories: {},
    excludedOurs: { pinned: 0, mediaAttachment: 0, tooFresh: 0 },
    oursBySource: { bot: 0, "persona-webhook": 0 },
  };
  const safe = [];
  for (const stats of results) {
    totals.scanned += stats.scanned;
    totals.pages += stats.pages;
    safe.push(...stats.safe);
    for (const [category, count] of Object.entries(stats.categories)) {
      totals.categories[category] = (totals.categories[category] ?? 0) + count;
    }
    for (const key of Object.keys(totals.excludedOurs)) {
      totals.excludedOurs[key] += stats.excludedOurs?.[key] ?? 0;
    }
    for (const key of Object.keys(totals.oursBySource)) {
      totals.oursBySource[key] += stats.oursBySource?.[key] ?? 0;
    }
  }
  const sixMonthsMs = 6 * 30.44 * 24 * 3600_000;
  const ageBuckets = {
    under14d: safe.filter((item) => item.at > nowMs - BULK_DELETE_MAX_AGE_MS).length,
    fourteenDaysTo6mo: safe.filter((item) =>
      item.at <= nowMs - BULK_DELETE_MAX_AGE_MS && item.at > nowMs - sixMonthsMs).length,
    over6mo: safe.filter((item) => item.at <= nowMs - sixMonthsMs).length,
  };
  const deletableBySource = {
    bot: safe.filter((item) => item.source === "bot").length,
    "persona-webhook": safe.filter((item) => item.source === "persona-webhook").length,
  };
  const bulkCutoff = nowMs - BULK_DELETE_MAX_AGE_MS + 3600_000;
  const safeRecent = safe.filter((item) => item.at > bulkCutoff).length;
  const safeOld = safe.length - safeRecent;
  const bulkBatches = results.reduce((sum, stats) => {
    const recent = stats.safe.filter((item) => item.at > bulkCutoff).length;
    return sum + Math.ceil(recent / 100);
  }, 0);
  const estimate = estimateDurations({ pages: totals.pages, safeRecent, safeOld, bulkBatches });
  const incomplete = results.filter((stats) => !stats.complete);

  console.log("---- DRY-RUN COUNT ----");
  console.log(`channels=${results.length} complete=${results.length - incomplete.length} incomplete=${incomplete.length}`);
  console.log(`scanned=${totals.scanned} pages=${totals.pages} requests=${client.requests} rateLimited=${client.rateLimited}`);
  console.log(`categories=${JSON.stringify(totals.categories)}`);
  console.log(`oursBySource=${JSON.stringify(totals.oursBySource)} deletableBySource=${JSON.stringify(deletableBySource)}`);
  console.log(`excludedOurs=${JSON.stringify(totals.excludedOurs)} ageBuckets=${JSON.stringify(ageBuckets)}`);
  console.log(`deletable scope=${scope} count=${safe.length} (recent bulk-eligible=${safeRecent}, older single-delete=${safeOld})`);
  console.log(
    `estimated delete time=${formatDuration(estimate.deleteSeconds.fast)}-${formatDuration(estimate.deleteSeconds.slow)} ` +
    `(scan itself at this size=${formatDuration(estimate.scanSeconds.fast)}-${formatDuration(estimate.scanSeconds.slow)})`);

  let deletion = null;
  if (mode === "delete") {
    if (incomplete.length > 0) {
      console.error("scan incomplete; refusing to delete from a partial count");
      process.exitCode = 2;
    } else {
      console.log(`deleting up to ${Math.min(maxDeletes, safe.length)} messages scope=${scope}...`);
      deletion = await deleteSafe(client, safe, {
        nowMs, maxDeletes, deadlineMs,
        channelMeta: new Map(results.map((stats) => [stats.channelId, stats])),
      });
      console.log(`deleted=${deletion.deleted} failed=${deletion.failed} bulkBatches=${deletion.bulkBatches} incomplete=${deletion.incomplete}`);
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    guildId: targetGuild,
    guildName,
    months,
    mode,
    scope,
    cutoff: new Date(cutoffMs).toISOString(),
    channels: results.map(({ safe: _safe, ...rest }) => ({
      ...rest,
      safeCount: _safe.length,
      oldestAt: rest.oldestAt ? new Date(rest.oldestAt).toISOString() : null,
      newestAt: rest.newestAt ? new Date(rest.newestAt).toISOString() : null,
    })),
    totals,
    safe: { total: safe.length, recent: safeRecent, old: safeOld, bulkBatches },
    deletableBySource,
    ageBuckets,
    estimateSeconds: estimate,
    requests: client.requests,
    rateLimited: client.rateLimited,
    deletion,
  };
  fs.writeFileSync("orphan-sweep-report.json", JSON.stringify(report, null, 2));
  const summary = [
    `## Discord orphan sweep (${mode})`,
    ``,
    `- Guild: ${guildName} (${targetGuild}), lookback ${months} months, scope ${scope}`,
    `- Channels/threads scanned: ${results.length} (${incomplete.length} incomplete)`,
    `- Messages scanned: ${totals.scanned} in ${totals.pages} pages`,
    `- Categories: ${JSON.stringify(totals.categories)}`,
    `- Ours by source: ${JSON.stringify(totals.oursBySource)}; deletable by source: ${JSON.stringify(deletableBySource)}`,
    `- Kept even in all-bot scope: ${JSON.stringify(totals.excludedOurs)} (pinned / media attachment / too fresh)`,
    `- Deletable age buckets: ${JSON.stringify(ageBuckets)}`,
    `- Deletable (${scope}): **${safe.length}** (recent ${safeRecent}, older ${safeOld})`,
    `- Estimated delete time: ${formatDuration(estimate.deleteSeconds.fast)}-${formatDuration(estimate.deleteSeconds.slow)}`,
    deletion ? `- Deleted: ${deletion.deleted}, failed: ${deletion.failed}` : `- Nothing deleted (dry run or refused).`,
    ``,
    `| Channel | Scanned | Safe | Bot-other | Complete |`,
    `|---|---:|---:|---:|---|`,
    ...results
      .sort((a, b) => b.safe.length - a.safe.length)
      .map((stats) =>
        `| #${stats.name} | ${stats.scanned} | ${stats.safe.length} | ${stats.categories["bot-other"] ?? 0} | ${stats.complete ? "yes" : stats.error ?? "no"} |`),
  ].join("\n");
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
  }
  console.log(summary);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error("orphan sweep failed:", error instanceof Error ? error.message : "unknown");
    process.exit(1);
  });
}
