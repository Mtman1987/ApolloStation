// Discord dev-store: MT's dev-override persistence while Turso writes are
// blocked. One DM message per store key in MT's inbox carries a gzipped JSON
// file attachment; edits replace the file in place (stable message ID, no
// inbox pile-up). Bot token stays server-side. Debounced whole-file writes.
// Later this becomes the user-opted-in data transparency/recovery export:
// same mechanism, per-user DM, code-verified ownership.
import { gzipSync, gunzipSync } from "node:zlib";

const TOKEN = process.env.DISCORD_BOT_TOKEN || "";
const USER_ID = process.env.DEV_STORE_DISCORD_USER_ID || "767875979561009173"; // MT, dev sandbox owner (not a secret)
const API = "https://discord.com/api/v10";

export const devStoreEnabled = Boolean(TOKEN && USER_ID);
export const devStoreStatus = { enabled: devStoreEnabled, lastSaveAt: null, lastSaveKey: null, lastError: null, lastLoadAt: null };

// Channel safety: the hardcoded channel is MT's DM and is only used for the
// default MT sandbox. If DEV_STORE_DISCORD_USER_ID is explicitly set (e.g. a
// bot-own store for round-trip tests), never fall back to MT's channel —
// open that user's DM instead, unless a channel is explicitly given.
let channelId = process.env.DEV_STORE_CHANNEL_ID
  || (process.env.DEV_STORE_DISCORD_USER_ID ? "" : "1416041303707353119");
const messageCache = new Map();
const timers = new Map();

async function discord(path, options = {}) {
  const res = await fetch(API + path, {
    ...options,
    headers: { authorization: `Bot ${TOKEN}`, "user-agent": "DiscordBot (https://spacemountain.live, 1.0)", ...(options.headers || {}) },
  });
  if (!res.ok) throw new Error(`discord ${path} HTTP ${res.status}`);
  return res.status === 204 ? null : res.json();
}

async function dmChannel() {
  if (channelId) return channelId;
  const channel = await discord("/users/@me/channels", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ recipient_id: USER_ID }),
  });
  channelId = channel.id;
  return channelId;
}

const marker = (key) => `spacemountain-dev-store:${key}`;

async function findMessage(key) {
  // Cache the whole message: callers need .id (edit) and .attachments (load).
  // Caching only the id broke every load after the first save in a process.
  if (messageCache.has(key)) return messageCache.get(key);
  const channel = await dmChannel();
  const messages = await discord(`/channels/${channel}/messages?limit=50`);
  const found = messages.find((m) => m.content === marker(key) && m.attachments?.length);
  if (found) messageCache.set(key, found);
  return found || null;
}

export async function devStoreLoad(key) {
  if (!devStoreEnabled) return null;
  const message = await findMessage(key);
  if (!message) return null;
  const res = await fetch(message.attachments[0].url);
  if (!res.ok) throw new Error("dev-store download HTTP " + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  devStoreStatus.lastLoadAt = new Date().toISOString();
  return JSON.parse(gunzipSync(buf).toString("utf8"));
}

async function devStoreWrite(key, value) {
  const channel = await dmChannel();
  const file = gzipSync(Buffer.from(JSON.stringify(value), "utf8"));
  const form = new FormData();
  form.append("payload_json", JSON.stringify({ content: marker(key), attachments: [{ id: 0, filename: `${key.replace(/[^a-z0-9-]/gi, "-")}.json.gz` }] }));
  form.append("files[0]", new Blob([file], { type: "application/gzip" }), `${key.replace(/[^a-z0-9-]/gi, "-")}.json.gz`);
  const existing = await findMessage(key);
  const message = existing
    ? await discord(`/channels/${channel}/messages/${existing.id}`, { method: "PATCH", body: form })
    : await discord(`/channels/${channel}/messages`, { method: "POST", body: form });
  messageCache.set(key, message);
  devStoreStatus.lastSaveAt = new Date().toISOString();
  devStoreStatus.lastSaveKey = key;
  devStoreStatus.lastError = null;
  console.log("[dev-store] saved " + key + " message " + message.id);
  return message.id;
}

// Debounced save: coalesce bursts into one edit.
export function devStoreSave(key, value) {
  if (!devStoreEnabled) return;
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(() => {
    devStoreWrite(key, value).catch((error) => {
      devStoreStatus.lastError = error.message;
      console.error("[dev-store] save failed for " + key + ": " + error.message);
    });
  }, 3000));
}

// Immediate save (no debounce) for snapshot writers and round-trip tests.
// Returns the Discord message id; throws on failure so callers can log it.
export async function devStoreSaveNow(key, value) {
  if (!devStoreEnabled) throw new Error("dev-store is not enabled (DISCORD_BOT_TOKEN missing)");
  clearTimeout(timers.get(key));
  try {
    return await devStoreWrite(key, value);
  } catch (error) {
    devStoreStatus.lastError = error.message;
    throw error;
  }
}
