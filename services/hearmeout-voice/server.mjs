// Lean HearMeOut voice worker (MT, 2026-12-20).
//
// Reuses the proven legacy bridge/persona modules from
// apps/hearmeout/legacy-worker/src, but NOT its fat server.js (which
// top-level imports Playwright/yt-dlp/ffmpeg paths). This entry:
//   - binds loopback only; the HearMeOut web process is the only caller
//   - auth = the existing HEARMEOUT_WORKER_CREDENTIAL as a Bearer token
//     (self-provisioned, already synced to Node 2; no new gate/secret)
//   - Discord = the existing proven DISCORD_BOT_TOKEN, one shared gateway
//     client inside the bridge module, Guilds+GuildVoiceStates intents
//   - media = LiveKit Cloud (the other guy's server); Node 2 only mixes
//     20ms PCM frames for the single bridge participant
//   - memory: native deps (discord.js/@discordjs/voice/rtc-node/wrtc)
//     load lazily on first bridge/persona start, so the idle process is
//     a bare Node HTTP server. Heap is capped by the supervisor.
// No Twitch anywhere in this path.
import { createServer } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, copyFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { createPreparedMediaHandler } from "./prepared-media.mjs";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const legacySrc = resolve(root, "apps/hearmeout/legacy-worker/src");
// Native deps are NOT bundled in the deploy tar (rtc-node/libwebrtc blew
// the Hostless upload limit twice). They install lazily to /tmp on first
// bridge/persona start — idle process and deploy stay lean, first start
// pays a one-time install, redeploys reinstall on demand.
const depsDir = process.env.HEARMEOUT_VOICE_DEPS_DIR ?? "/tmp/hearmeout-voice-deps";
let depsReady = null;
async function ensureDeps() {
  if (existsSync(resolve(depsDir, "node_modules/discord.js")) && existsSync(resolve(depsDir, "node_modules/@livekit/rtc-node"))) return;
  if (!depsReady) {
    depsReady = (async () => {
      mkdirSync(depsDir, { recursive: true });
      copyFileSync(resolve(here, "package.json"), resolve(depsDir, "package.json"));
      console.info("[hearmeout-voice] installing voice deps to " + depsDir + " (first bridge start)");
      await execFileAsync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--prefix", depsDir], { timeout: 600_000, env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "true" } });
      console.info("[hearmeout-voice] voice deps installed");
    })().catch((error) => { depsReady = null; throw error; });
  }
  return depsReady;
}
function requireFromDeps() {
  return createRequire(resolve(depsDir, "package.json"));
}

const PORT = Number(process.env.HEARMEOUT_VOICE_PORT ?? 3215);
const CREDENTIAL = (process.env.HEARMEOUT_WORKER_CREDENTIAL ?? "").trim();
const BOT_TOKEN = (process.env.DISCORD_BOT_TOKEN ?? "").trim();
const LIVEKIT_URL = (process.env.LIVEKIT_URL ?? process.env.NEXT_PUBLIC_LIVEKIT_URL ?? "").trim();
const LIVEKIT_API_KEY = (process.env.LIVEKIT_API_KEY ?? "").trim();
const LIVEKIT_API_SECRET = (process.env.LIVEKIT_API_SECRET ?? "").trim();
const SELF_ORIGIN = `http://127.0.0.1:${PORT}`;

let bridgeModule = null;
let personaModule = null;
const personas = new Map(); // `${roomId}:${personaId}` -> PersonaSession

async function loadBridge() {
  if (!bridgeModule) { await ensureDeps(); bridgeModule = requireFromDeps()(resolve(legacySrc, "discord-voice-bridge.js")); }
  return bridgeModule;
}
async function loadPersona() {
  if (!personaModule) { await ensureDeps(); personaModule = requireFromDeps()(resolve(legacySrc, "persona-session.js")); }
  return personaModule;
}

function authorized(request) {
  if (!CREDENTIAL) return false;
  const header = String(request.headers.authorization ?? "");
  const expected = `Bearer ${CREDENTIAL}`;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  response.end(body);
}

async function readJson(request, limitBytes = 8 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > limitBytes) throw Object.assign(new Error("request too large"), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// LiveKit access token (HS256 JWT) — same grant shape the legacy app
// minted: roomJoin + publish/subscribe/data for the bridge/persona.
function mintLiveKitToken({ roomId, identity, name, metadata }) {
  if (!LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) throw new Error("LiveKit credentials are not configured on the voice worker");
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    iss: LIVEKIT_API_KEY,
    sub: identity,
    name: name || identity,
    nbf: now - 5,
    exp: now + 6 * 60 * 60,
    ...(metadata ? { metadata: typeof metadata === "string" ? metadata : JSON.stringify(metadata) } : {}),
    video: { roomJoin: true, room: roomId, canPublish: true, canSubscribe: true, canPublishData: true },
  };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode(header)}.${encode(payload)}`;
  const signature = createHmac("sha256", LIVEKIT_API_SECRET).update(unsigned).digest("base64url");
  return `${unsigned}.${signature}`;
}

// Minimal WAV (s16le) -> 48kHz mono s16le PCM, pure JS (no ffmpeg).
function wavToPcm48kMono(buffer) {
  if (buffer.length < 44 || buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("persona speech must be a WAV data URI");
  }
  let offset = 12;
  let channels = 1;
  let sampleRate = 48000;
  let bitsPerSample = 16;
  let data = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === "fmt ") {
      channels = buffer.readUInt16LE(start + 2);
      sampleRate = buffer.readUInt32LE(start + 4);
      bitsPerSample = buffer.readUInt16LE(start + 14);
    } else if (id === "data") {
      data = buffer.subarray(start, Math.min(buffer.length, start + size));
      break;
    }
    offset = start + size + (size % 2);
  }
  if (!data || bitsPerSample !== 16 || channels < 1) throw new Error("unsupported WAV format for persona speech");
  const frames = Math.floor(data.length / (2 * channels));
  const mono = new Int16Array(frames);
  for (let i = 0; i < frames; i += 1) {
    let sum = 0;
    for (let c = 0; c < channels; c += 1) sum += data.readInt16LE((i * channels + c) * 2);
    mono[i] = Math.round(sum / channels);
  }
  if (sampleRate === 48000) return Buffer.from(mono.buffer, mono.byteOffset, mono.byteLength);
  const outFrames = Math.max(1, Math.round((frames * 48000) / sampleRate));
  const out = new Int16Array(outFrames);
  for (let i = 0; i < outFrames; i += 1) {
    const pos = (i * sampleRate) / 48000;
    const lo = Math.floor(pos);
    const hi = Math.min(frames - 1, lo + 1);
    out[i] = Math.round(mono[lo] + (mono[hi] - mono[lo]) * (pos - lo));
  }
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}

// Direct voice-channel speech (MT 2026-12-22): when Athena/Stella
// replies in a voice channel's text chat, the bot joins that voice
// channel and speaks the clip live instead of posting a voice note
// MT has to tap play on. One connection per guild, clips queue,
// bot leaves after 90s idle. Same bot token/deps as the bridge.
let vcClient = null;
let vcClientReady = null;
const vcSessions = new Map(); // guildId -> {connection, player, queue, playing, idleTimer}
async function loadVcClient() {
  if (vcClientReady) return vcClientReady;
  vcClientReady = (async () => {
    await ensureDeps();
    const req = requireFromDeps();
    const { Client, GatewayIntentBits } = req("discord.js");
    vcClient = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
    await vcClient.login(BOT_TOKEN);
    return vcClient;
  })().catch((error) => { vcClientReady = null; throw error; });
  return vcClientReady;
}
async function speakInVoiceChannel({ guildId, channelId, bytes, contentType }) {
  if (!BOT_TOKEN) throw new Error("DISCORD_BOT_TOKEN is not configured on the voice worker");
  const req = requireFromDeps();
  const { joinVoiceChannel, createAudioPlayer, createAudioResource, AudioPlayerStatus, VoiceConnectionStatus, entersState, StreamType, NoSubscriberBehavior } = req("@discordjs/voice");
  const client = await loadVcClient();
  const guild = await client.guilds.fetch(guildId);
  const channel = await guild.channels.fetch(channelId);
  if (!channel || ![2, 13].includes(channel.type)) throw new Error("channel is not a voice channel");
  let session = vcSessions.get(guildId);
  if (!session || session.connection.state.status === VoiceConnectionStatus.Destroyed) {
    const connection = joinVoiceChannel({ channelId, guildId, adapterCreator: guild.voiceAdapterCreator, selfDeaf: true, selfMute: false });
    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
    connection.subscribe(player);
    session = { connection, player, queue: [], playing: false, idleTimer: null, channelId };
    vcSessions.set(guildId, session);
    connection.on(VoiceConnectionStatus.Disconnected, () => { vcSessions.delete(guildId); });
  } else if (session.channelId !== channelId) {
    session.connection.rejoin({ channelId, selfDeaf: true, selfMute: false });
    session.channelId = channelId;
  }
  if (session.idleTimer) { clearTimeout(session.idleTimer); session.idleTimer = null; }
  await entersState(session.connection, VoiceConnectionStatus.Ready, 20_000);
  return new Promise((resolve, reject) => {
    session.queue.push({ bytes, contentType, resolve, reject });
    void drainVcQueue(guildId, session, { createAudioResource, AudioPlayerStatus, StreamType });
  });
}
async function drainVcQueue(guildId, session, voice) {
  if (session.playing) return;
  const item = session.queue.shift();
  if (!item) {
    session.idleTimer = setTimeout(() => {
      try { session.connection.destroy(); } catch {}
      vcSessions.delete(guildId);
    }, 90_000);
    session.idleTimer.unref?.();
    return;
  }
  session.playing = true;
  try {
    const isOgg = item.contentType === "audio/ogg" || item.bytes.subarray(0, 4).toString("ascii") === "OggS";
    const resource = voice.createAudioResource(Readable.from(item.bytes), { inputType: isOgg ? voice.StreamType.OggOpus : voice.StreamType.Arbitrary });
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("voice playback timed out")), 180_000);
      const onIdle = () => { cleanup(); resolve(); };
      const onError = (error) => { cleanup(); reject(error); };
      const cleanup = () => { clearTimeout(timer); session.player.off(voice.AudioPlayerStatus.Idle, onIdle); session.player.off("error", onError); };
      session.player.once(voice.AudioPlayerStatus.Idle, onIdle);
      session.player.once("error", onError);
    });
    session.player.play(resource);
    await done;
    item.resolve({ success: true, spoken: true, queued: session.queue.length });
  } catch (error) {
    item.reject(error);
  } finally {
    session.playing = false;
    void drainVcQueue(guildId, session, voice);
  }
}

const handlePreparedMedia = createPreparedMediaHandler({
  cacheDir: process.env.MUSIC_CACHE_DIR || "/tmp/music",
  hlsDir: process.env.WATCH_HLS_DIR || "/tmp/watch-hls",
  legacySrc,
});

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", SELF_ORIGIN);
    if (request.method === "GET" && url.pathname === "/health") {
      return send(response, 200, {
        ok: true,
        service: "hearmeout-voice",
        configured: Boolean(CREDENTIAL && BOT_TOKEN && LIVEKIT_URL && LIVEKIT_API_KEY && LIVEKIT_API_SECRET),
        bridgeLoaded: Boolean(bridgeModule),
        bridges: bridgeModule ? bridgeModule.listVoiceBridges().length : 0,
        personas: personas.size,
      });
    }
    if (!authorized(request)) return send(response, 401, { success: false, message: "unauthorized" });

    // Donor prepared-media routes on Node 2 loopback (was hmo-dj-worker Fly).
    if (await handlePreparedMedia(request, response, url)) return;

    // Token callback the legacy bridge/persona modules call (appUrl = self).
    if (request.method === "POST" && url.pathname === "/api/livekit-token") {
      const body = await readJson(request);
      const roomId = String(body.roomId ?? "").trim();
      if (!roomId) return send(response, 400, { success: false, message: "roomId required" });
      const identity = String(body.bridgeIdentity ?? (body.personaId ? `persona:${body.personaId}` : "discord-mixed")).trim();
      const token = mintLiveKitToken({ roomId, identity, name: body.userName ?? body.displayName, metadata: body.bridgeMetadata ?? body.personaMetadata });
      return send(response, 200, { token, url: LIVEKIT_URL });
    }
    // PeerJS presence registry: bridge publishes a deterministic peer id;
    // browser mesh discovery rides the RTC gateway, so presence is ack-only.
    if (url.pathname === "/api/peer-voice/register") {
      if (request.method === "POST") await readJson(request).catch(() => ({}));
      return send(response, 200, { ok: true });
    }

    if (url.pathname === "/voice-bridge" && request.method === "GET") {
      const roomId = url.searchParams.get("roomId");
      if (!bridgeModule) return send(response, 200, roomId ? { running: false } : { instances: [] });
      return send(response, 200, roomId ? bridgeModule.getVoiceBridgeStatus(roomId) : { instances: bridgeModule.listVoiceBridges() });
    }
    if (url.pathname === "/voice-bridge" && request.method === "POST") {
      const body = await readJson(request);
      const roomId = String(body.roomId ?? "").trim();
      if (!roomId) return send(response, 400, { success: false, message: "Missing roomId" });
      if (body.action === "stop") {
        if (!bridgeModule) return send(response, 200, { success: true, status: { running: false } });
        return send(response, 200, await bridgeModule.stopVoiceBridge(roomId));
      }
      if (body.action !== "start") return send(response, 400, { success: false, message: "Invalid action" });
      if (!BOT_TOKEN) return send(response, 500, { success: false, message: "DISCORD_BOT_TOKEN is not configured on the voice worker" });
      if (!LIVEKIT_URL) return send(response, 500, { success: false, message: "LIVEKIT_URL is not configured on the voice worker" });
      if (!body.guildId || !body.voiceChannelId) return send(response, 400, { success: false, message: "Missing guildId or voiceChannelId" });
      const bridge = await loadBridge();
      const result = await bridge.startVoiceBridge({
        roomId,
        guildId: String(body.guildId),
        voiceChannelId: String(body.voiceChannelId),
        token: BOT_TOKEN,
        appUrl: SELF_ORIGIN,
        workerHeaders: { authorization: `Bearer ${CREDENTIAL}` },
        livekitUrl: LIVEKIT_URL,
        audioProfile: body.audioProfile,
        discordReceiveGain: body.discordReceiveGain,
      });
      return send(response, result?.success === false ? 409 : 200, result);
    }
    if (request.method === "POST" && url.pathname.startsWith("/voice-bridge/")) {
      const body = await readJson(request);
      const roomId = String(body.roomId ?? "").trim();
      if (!roomId) return send(response, 400, { success: false, message: "Missing roomId" });
      if (!bridgeModule) return send(response, 200, { success: true, status: { running: false } });
      if (url.pathname === "/voice-bridge/gate") return send(response, 200, bridgeModule.setVoiceBridgeRoomOutbound(roomId, body.roomVoiceOutboundEnabled === true));
      if (url.pathname === "/voice-bridge/audio-profile") return send(response, 200, bridgeModule.setVoiceBridgeAudioProfile(roomId, body.audioProfile));
      if (url.pathname === "/voice-bridge/receive-gain") return send(response, 200, bridgeModule.setVoiceBridgeDiscordReceiveGain(roomId, body.discordReceiveGain));
      return send(response, 404, { success: false, message: "unknown voice-bridge route" });
    }

    if (request.method === "POST" && url.pathname === "/vc-speak") {
      const body = await readJson(request, 16 * 1024 * 1024);
      const guildId = String(body.guildId ?? "").trim();
      const channelId = String(body.channelId ?? "").trim();
      if (!/^\d{5,30}$/.test(guildId) || !/^\d{5,30}$/.test(channelId)) return send(response, 400, { success: false, message: "guildId and channelId snowflakes required" });
      const bytes = Buffer.from(String(body.audioBase64 ?? ""), "base64");
      if (bytes.length < 100) return send(response, 400, { success: false, message: "audioBase64 clip required" });
      const result = await speakInVoiceChannel({ guildId, channelId, bytes, contentType: String(body.contentType ?? "audio/ogg") });
      return send(response, 200, result);
    }
    if (request.method === "POST" && url.pathname === "/persona") {
      const body = await readJson(request);
      const roomId = String(body.roomId ?? "").trim();
      const personaId = String(body.personaId ?? "").trim();
      if (!roomId || !personaId) return send(response, 400, { success: false, message: "roomId and personaId are required" });
      const key = `${roomId}:${personaId}`;
      if (body.action === "leave") {
        const existing = personas.get(key);
        personas.delete(key);
        await existing?.stop().catch(() => {});
        return send(response, 200, { success: true, action: "leave", roomId, personaId });
      }
      if (body.action !== "join") return send(response, 400, { success: false, message: "Invalid action" });
      if (!LIVEKIT_URL) return send(response, 500, { success: false, message: "LIVEKIT_URL is not configured on the voice worker" });
      const existing = personas.get(key);
      if (existing?.isHealthy()) return send(response, 200, { success: true, action: "join", roomId, personaId, transportHealthy: true });
      await existing?.stop().catch(() => {});
      const { PersonaSession } = await loadPersona();
      const token = mintLiveKitToken({
        roomId,
        identity: `persona:${personaId}`,
        name: body.displayName || personaId,
        metadata: { type: "persona", personaId, ownerTenantId: body.ownerTenantId || "", avatar: body.avatar || "" },
      });
      const session = new PersonaSession({ roomId, personaId, displayName: body.displayName || personaId, avatar: body.avatar || "", livekitUrl: LIVEKIT_URL, token, research: false });
      await session.start();
      personas.set(key, session);
      return send(response, 200, { success: true, action: "join", roomId, personaId, transportHealthy: session.isHealthy() });
    }
    if (request.method === "POST" && url.pathname === "/persona/speak") {
      const body = await readJson(request, 32 * 1024 * 1024);
      const key = `${String(body.roomId ?? "").trim()}:${String(body.personaId ?? "").trim()}`;
      const session = personas.get(key);
      if (!session?.isHealthy()) return send(response, 409, { success: false, message: "Persona LiveKit transport is stale; re-invite the persona" });
      const match = /^data:audio\/(?:wav|x-wav|wave);base64,(.+)$/s.exec(String(body.audioDataUri ?? ""));
      if (!match) return send(response, 400, { success: false, message: "audioDataUri must be a WAV data URI" });
      const pcm = wavToPcm48kMono(Buffer.from(match[1], "base64"));
      await session.pushPcm(pcm);
      return send(response, 200, { success: true, bytes: pcm.length, transportHealthy: true });
    }

    return send(response, 404, { success: false, message: "unknown route" });
  } catch (error) {
    const status = Number(error?.status) || 500;
    console.error("[hearmeout-voice]", error?.message || error);
    if (!response.headersSent) send(response, status, { success: false, message: String(error?.message || "voice worker failure").slice(0, 300) });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.info(`[hearmeout-voice] loopback voice worker on ${SELF_ORIGIN} configured=${Boolean(CREDENTIAL && BOT_TOKEN && LIVEKIT_URL && LIVEKIT_API_KEY && LIVEKIT_API_SECRET)}`);
});
