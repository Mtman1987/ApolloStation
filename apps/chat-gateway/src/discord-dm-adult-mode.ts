import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SpmtClient } from "@spmt/sdk";
import { resolveProviderIdentity } from "@spmt/sdk/provider-identity";
import {
  applyGifToEmbed, attachControls, buildAthenaEmbed, buildControlField, chunkEmbedText,
  discordRest, fetchGifAttachmentUrl, loadPrivateDmDevStore, loadPrivateDmState,
  privateDmControlBaseUrl, resolvePrivateDmControlSecret, savePrivateDmState,
  type DevStoreLike, type PrivateDmState,
} from "@spmt/streamweaver";
import type { ChatProviderSenderV1, ProviderChatEnvelopeV1 } from "./index.js";

type DmMessage = ProviderChatEnvelopeV1;
type IdentityResolver = typeof resolveProviderIdentity;
type AssistantClient = Pick<SpmtClient, "invokeCommunityAssistant" | "getExecutionJob">;

// MT's DM channel with the bot (not a secret; same default the dev-store
// client carries). DEV_STORE_CHANNEL_ID overrides when provisioned.
const MT_DM_CHANNEL_ID = "1416041303707353119";
const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024; // heap cap is 128MB; stream, don't buffer
const MAX_GIF_BYTES = 8 * 1024 * 1024;

export class DiscordDmAdultModeStore {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    this.db.exec("CREATE TABLE IF NOT EXISTS discord_dm_preferences(tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,adult_mode INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL,PRIMARY KEY(tenant_id,user_id)) STRICT; CREATE TABLE IF NOT EXISTS discord_dm_processed(tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,message_id TEXT NOT NULL,processed_at TEXT NOT NULL,PRIMARY KEY(tenant_id,user_id,message_id)) STRICT");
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
  close(): void { this.db.close(); }
}

/**
 * Routes only owner-linked Discord DMs through Apollo's hosted Stellar
 * assistant API. Replies are embeds with the emoji-link control strip
 * (🎞️/🚫 special-GIF toggle, 🗑️ delete; no components, plain-text
 * footer), falling back to the plain-text sender if the embed POST
 * fails. A 60s DM sweep over MT's DM channel catches messages the
 * gateway missed; cursor + special-GIF slot persist in the dev-store.
 */
export class DiscordDmAdultModeAssistant {
  private readonly settings: DiscordDmAdultModeStore;
  private state?: PrivateDmState;
  private devStore: DevStoreLike | undefined;
  private devStoreChecked = false;
  private lastSweepAt = 0;
  private sweepRunning = false;
  private sweepDisabledLogged = false;
  private gifQueue: Promise<unknown> = Promise.resolve();
  constructor(private readonly options: {
    client: AssistantClient;
    sender: ChatProviderSenderV1;
    databasePath: string;
    resolveIdentity?: IdentityResolver;
    waitMs?: number;
    pollMs?: number;
    discordBotToken?: string;
    fetchImpl?: typeof fetch;
    controlBaseUrl?: string;
    devStore?: DevStoreLike;
    sweepTenantId?: string;
    sweepConnectionId?: string;
    sweepChannelId?: string;
    ffmpegBinary?: string;
  }) {
    this.settings = new DiscordDmAdultModeStore(options.databasePath);
  }
  close(): void { this.settings.close(); }

  private botToken(): string {
    return (this.options.discordBotToken ?? process.env.DISCORD_BOT_TOKEN ?? "").trim();
  }
  private fetchImpl(): typeof fetch { return this.options.fetchImpl ?? fetch; }
  private dmChannelId(): string {
    return (this.options.sweepChannelId ?? process.env.DEV_STORE_CHANNEL_ID ?? MT_DM_CHANNEL_ID).trim();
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
    if (this.state) return this.state;
    const store = await this.store();
    if (!store) return undefined;
    try {
      this.state = await loadPrivateDmState(store);
    } catch (error) {
      console.error("[discord-dm] dev-store state load failed:", error instanceof Error ? error.message : "unknown error");
      return undefined;
    }
    return this.state;
  }

  private async persistState(): Promise<void> {
    if (!this.state) return;
    const store = await this.store();
    if (!store) return;
    try {
      await savePrivateDmState(store, this.state);
    } catch (error) {
      console.error("[discord-dm] dev-store state save failed:", error instanceof Error ? error.message : "unknown error");
    }
  }

  async handle(message: DmMessage): Promise<void> {
    if (message.provider !== "discord" || message.guildId || message.isBot || !message.text.trim()) return;
    let identity;
    try {
      identity = await (this.options.resolveIdentity ?? resolveProviderIdentity)(this.options.client as SpmtClient,message.tenantId,"discord",message.providerUserId);
    } catch {
      return; // Unlinked DMs are ignored; no passive identity is created.
    }
    if (identity.tenantRole !== "owner" || !this.settings.claimMessage(message.tenantId,identity.userId,message.messageId)) return;

    const action = adultModeCommand(message.text);
    const enabled = this.settings.adultMode(message.tenantId,identity.userId);
    if (action) {
      const next = action === "status" ? enabled : action === "on" ? true : action === "off" ? false : !enabled;
      if (action !== "status") this.settings.setAdultMode(message.tenantId,identity.userId,next);
      await this.reply(message, action === "status"
        ? `Adult Mode is ${enabled ? "ON" : "OFF"}.`
        : `Adult Mode is now ${next ? "ON" : "OFF"}.`);
      return;
    }

    // Special-GIF capture: a video/GIF attachment becomes the toggleable
    // GIF slot. Never invents generation; conversion degrades honestly.
    const gifNote = await this.captureSpecialGif(message).catch((error) => {
      console.error("[discord-dm] special GIF capture failed:", error instanceof Error ? error.message : "unknown error");
      return undefined;
    });
    const bareAttachment = message.text.trim() === "[Attachment]";
    if (gifNote && bareAttachment) {
      await this.reply(message, gifNote);
      return;
    }

    const presentation = {
      personaId: "discord-private-assistant",
      displayName: "Athena",
      instructions: [
        "You are the owner's private Discord DM assistant.",
        "Answer the latest message directly and naturally. Do not mention internal model names, Qwen, local inference, or provider routing.",
        enabled
          ? "Adult Mode is enabled: use a candid, mature conversational tone where appropriate, while following applicable safety rules."
          : "Adult Mode is disabled: keep the conversation within the standard assistant tone and boundaries.",
      ].join("\n"),
      memoryPolicy: "conversation" as const,
    };
    const requestKey = `discord-dm:${createHash("sha256").update(message.tenantId + ":" + identity.userId + ":" + message.messageId).digest("hex").slice(0,32)}`;
    const accepted = await this.options.client.invokeCommunityAssistant(message.tenantId, {
      userId: identity.userId,
      message: `Private Discord message from ${message.displayName || message.username}:\n${message.text}`,
      surface: "app",
      conversationId: `discord-private:${identity.userId}`,
      routingPreference: "automatic",
      remember: true,
      presentation,
    },requestKey);
    if (accepted.status !== "accepted") {
      if (gifNote) await this.reply(message, gifNote);
      return;
    }

    const deadline = Date.now() + (this.options.waitMs ?? 90_000);
    while (Date.now() < deadline) {
      const job = await this.options.client.getExecutionJob(message.tenantId,accepted.jobId);
      if (job.billedUserId !== identity.userId) throw new Error("Discord DM assistant job ownership mismatch");
      if (job.state === "succeeded") {
        const answer = String(job.result?.text ?? "").trim();
        const provider = typeof job.result?.provider === "string" && job.result.provider.trim()
          ? job.result.provider.trim().slice(0, 60) : undefined;
        const text = [answer, gifNote].filter(Boolean).join("\n\n");
        if (text) await this.reply(message, text, provider);
        return;
      }
      if (["failed","cancelled","dead-letter"].includes(job.state)) {
        if (gifNote) await this.reply(message, gifNote);
        return;
      }
      await new Promise(resolve => setTimeout(resolve,this.options.pollMs ?? 1_000));
    }
    if (gifNote) await this.reply(message, gifNote);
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
      state.lastKnownId = raw.id as string;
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

  private async captureSpecialGif(message: DmMessage): Promise<string | undefined> {
    const attachments = message.rich?.attachments ?? [];
    const candidate = attachments.find((item) => isVideoAttachment(item) || isGifAttachment(item));
    if (!candidate) return undefined;
    // Serialize conversions: one ffmpeg at a time on the tiny node.
    const run = this.gifQueue.then(() => this.captureSpecialGifInner(message, candidate));
    this.gifQueue = run.catch(() => undefined);
    return run;
  }

  private async captureSpecialGifInner(
    message: DmMessage,
    attachment: { url: string; name: string; contentType?: string; size?: number },
  ): Promise<string> {
    const state = await this.loadState();
    const token = this.botToken();
    const size = attachment.size ?? 0;
    if (!state || !token) {
      return "I saw that media, but the special-GIF store isn't available on this node yet, so I couldn't keep it as your special GIF.";
    }
    if (size > MAX_VIDEO_BYTES) {
      state.gifSourceMessageId = message.messageId;
      await this.persistState();
      return "That file is over 25MB, so I didn't convert it — your special GIF is unchanged.";
    }
    const directory = await mkdtemp(join(tmpdir(), "apollo-dm-gif-"));
    try {
      const inputPath = join(directory, "input");
      const downloaded = await this.downloadToFile(attachment.url, inputPath);
      if (!downloaded) {
        state.gifSourceMessageId = message.messageId;
        await this.persistState();
        return "I couldn't download that attachment within the node's size limit, so your special GIF is unchanged.";
      }
      let gifPath = inputPath;
      if (isVideoAttachment(attachment) && !isGifAttachment(attachment)) {
        gifPath = join(directory, "special.gif");
        const converted = await this.convertVideoToGif(inputPath, gifPath);
        if (!converted) {
          state.gifSourceMessageId = message.messageId;
          await this.persistState();
          return "Video-to-GIF conversion isn't available on this node right now (no working ffmpeg), so that video was not set as your special GIF. Send a GIF directly and I'll keep it.";
        }
      }
      const gifStat = await stat(gifPath);
      if (gifStat.size > MAX_GIF_BYTES) {
        state.gifSourceMessageId = message.messageId;
        await this.persistState();
        return "That GIF came out too large for the DM slot, so your special GIF is unchanged.";
      }
      const bytes = await readFile(gifPath);
      const form = new FormData();
      form.append("payload_json", JSON.stringify({
        content: "🎞️ Special GIF slot — tap 🎞️/🚫 on any Athena reply to show or hide it.",
        attachments: [{ id: 0, filename: "special.gif" }],
        allowed_mentions: { parse: [] },
      }));
      form.append("files[0]", new Blob([bytes], { type: "image/gif" }), "special.gif");
      const response = await this.fetchImpl()(`https://discord.com/api/v10/channels/${message.channelId}/messages`, {
        method: "POST",
        headers: {
          authorization: `Bot ${token}`,
          "user-agent": "DiscordBot (https://spacemountain.live, 1.0)",
        },
        body: form,
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        return `Discord refused the GIF upload (HTTP ${response.status}), so your special GIF is unchanged.`;
      }
      const posted = await response.json() as { id?: unknown; attachments?: Array<{ url?: unknown }> };
      if (typeof posted.id !== "string") return "The GIF upload didn't return a message id, so your special GIF is unchanged.";
      state.gifMessageId = posted.id;
      state.gifEnabled = true;
      state.gifSourceMessageId = message.messageId;
      const url = posted.attachments?.[0]?.url;
      if (typeof url === "string") state.gifUrl = url;
      await this.persistState();
      return "🎞️ Saved as your special GIF — it's on now. Tap 🚫 on any of my replies to hide it, 🎞️ to bring it back.";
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

  private convertVideoToGif(inputPath: string, outputPath: string): Promise<boolean> {
    const binary = this.options.ffmpegBinary ?? process.env.FFMPEG_BINARY ?? "ffmpeg";
    // Donor recipe: fps=12, scale=480, single-pass palette, first 10s.
    const filter = "fps=12,scale=480:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5";
    return new Promise((resolve) => {
      execFile(binary, [
        "-hide_banner", "-loglevel", "error", "-threads", "1", "-y",
        "-t", "10", "-i", inputPath, "-vf", filter, "-loop", "0", outputPath,
      ], { timeout: 120_000, maxBuffer: 1024 * 1024 }, (error) => resolve(!error));
    });
  }

  private async reply(message: DmMessage, text: string, provider?: string): Promise<void> {
    const token = this.botToken();
    if (token) {
      try {
        await this.replyEmbed(message, text, provider, token);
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

  private async replyEmbed(message: DmMessage, text: string, provider: string | undefined, token: string): Promise<void> {
    const state = await this.loadState().catch(() => undefined);
    const secret = resolvePrivateDmControlSecret() || token;
    const baseUrl = this.options.controlBaseUrl ?? privateDmControlBaseUrl();
    let gifUrl: string | undefined;
    if (state?.gifEnabled && state.gifMessageId) {
      gifUrl = await fetchGifAttachmentUrl(token, message.channelId, state.gifMessageId, this.fetchImpl())
        .catch(() => undefined) ?? state.gifUrl;
    }
    const chunks = chunkEmbedText(text);
    for (const [index, chunk] of chunks.entries()) {
      const embed = buildAthenaEmbed(chunk, provider);
      const posted = await discordRest(token, "POST", `/channels/${message.channelId}/messages`, {
        embeds: [embed],
        allowed_mentions: { parse: [] },
        ...(index === 0 ? { message_reference: { message_id: message.messageId, fail_if_not_exists: false } } : {}),
      }, this.fetchImpl());
      if (posted.status !== 200 && posted.status !== 201) {
        throw new Error(`Discord embed POST HTTP ${posted.status}`);
      }
      const postedId = (posted.body as { id?: unknown } | null)?.id;
      if (typeof postedId !== "string" || !secret) continue;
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
        baseUrl, channelId: message.channelId, messageId: postedId,
        gifEnabled: Boolean(state?.gifEnabled),
        ...(state?.gifMessageId ? { gifMessageId: state.gifMessageId } : {}),
        secret,
      }));
      const patched = await discordRest(token, "PATCH",
        `/channels/${message.channelId}/messages/${postedId}`,
        { embeds: [next], allowed_mentions: { parse: [] } }, this.fetchImpl());
      if (patched.status !== 200) {
        console.error(`[discord-dm] control-strip PATCH failed: HTTP ${patched.status}`);
      }
    }
  }
}

function isVideoAttachment(item: { name: string; contentType?: string }): boolean {
  return (item.contentType ?? "").startsWith("video/") || /\.(mp4|mov|webm)$/i.test(item.name);
}
function isGifAttachment(item: { name: string; contentType?: string }): boolean {
  return item.contentType === "image/gif" || /\.gif$/i.test(item.name);
}

type AdultModeAction = "on" | "off" | "toggle" | "status";
function adultModeCommand(input: string): AdultModeAction | undefined {
  const value = input.trim().toLowerCase().replace(/[’]/g,"'").replace(/\s+/g," ")
    .replace(/^@?spmt(?:\s+|\s*[:,.-]\s*)/,"").replace(/^!+/,"").trim();
  const match = /^(?:adult|adult mode|mature|mature mode)(?:\s+(on|off|toggle|status))?[.!?]*$/.exec(value);
  return match ? (match[1] as AdultModeAction | undefined) ?? "toggle" : undefined;
}
