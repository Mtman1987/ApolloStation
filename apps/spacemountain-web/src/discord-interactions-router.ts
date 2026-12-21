import { createPublicKey, verify } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Single Discord Interactions Endpoint for the shared SPMT Discord app.
 *
 * Discord allows one Interactions Endpoint URL per application, but two
 * Apollo apps own interactions: HearMeOut (Node 2: sr/wr/np slash commands
 * and music/room components) and DiscordStreamHub (Node 1: applications,
 * calendar, onboarding, partner schedules, raid trains). This router lives
 * on Node 1 at POST /api/discord/interactions, verifies the Ed25519
 * signature once with the existing DISCORD_PUBLIC_KEY, answers PING
 * locally, and forwards the intact signed body to the owning handler,
 * whose own existing verification still passes. No new secret or process.
 *
 * Degrade, never crash: without a valid public key the router stays out of
 * the way (legacy HearMeOut forwarding); a missing/down upstream answers
 * with an ephemeral Discord message instead of an HTTP error Discord would
 * surface as a failed interaction.
 */
export type DiscordInteractionRoute = "ping" | "hearmeout" | "discord-stream-hub";

const HEARMEOUT_COMMANDS = new Set(["sr", "wr", "np", "songrequest", "watchrequest", "nowplaying"]);
// Spec prefixes (hmo_/request_song/music/room) plus the two remaining
// HearMeOut component ids its handler owns (join_queue:, mute_toggle:).
const HEARMEOUT_CUSTOM_ID_PREFIXES = ["hmo_", "request_song", "music", "room", "join_queue", "mute_toggle"];

export function discordInteractionRoute(interaction: Record<string, any>): DiscordInteractionRoute {
  if (interaction?.type === 1) return "ping";
  const name = String(interaction?.data?.name ?? "").toLowerCase();
  if (HEARMEOUT_COMMANDS.has(name)) return "hearmeout";
  const customId = String(interaction?.data?.custom_id ?? "");
  if (customId && HEARMEOUT_CUSTOM_ID_PREFIXES.some((prefix) => customId.startsWith(prefix))) return "hearmeout";
  return "discord-stream-hub";
}

export function verifyDiscordInteractionSignature(
  rawBody: Buffer,
  signatureHex: string,
  timestamp: string,
  publicKeyHex: string,
  nowSeconds: number = Date.now() / 1000,
): boolean {
  try {
    const publicKey = String(publicKeyHex ?? "").trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(publicKey)) return false;
    if (!/^[0-9a-f]{128}$/i.test(String(signatureHex ?? ""))) return false;
    // Same replay window HearMeOut already enforces downstream.
    if (!/^\d{1,12}$/.test(String(timestamp ?? "")) || Math.abs(nowSeconds - Number(timestamp)) > 300) return false;
    const key = createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKey, "hex")]),
      format: "der",
      type: "spki",
    });
    return verify(null, Buffer.concat([Buffer.from(timestamp, "utf8"), rawBody]), key, Buffer.from(signatureHex, "hex"));
  } catch {
    return false;
  }
}

export interface DiscordInteractionsRouterOptions {
  publicKeyHex?: string | undefined;
  hearMeOutOrigin?: string | undefined;
  discordStreamHubOrigin?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}

/** Returns true when the router answered; false leaves legacy routing in place. */
export async function handleDiscordInteractionsRouter(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  options: DiscordInteractionsRouterOptions,
): Promise<boolean> {
  if (url.pathname !== "/api/discord/interactions") return false;
  const publicKeyHex = String(options.publicKeyHex ?? "").trim();
  // Unconfigured: do not break the pre-router HearMeOut forwarding path.
  if (!/^[0-9a-f]{64}$/i.test(publicKeyHex)) return false;
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "method_not_allowed" });
    return true;
  }
  let raw: Buffer;
  try {
    raw = await readBody(request, 1024 * 1024);
  } catch {
    sendJson(response, 413, { error: "body_too_large" });
    return true;
  }
  const timestamp = String(request.headers["x-signature-timestamp"] ?? "");
  const signature = String(request.headers["x-signature-ed25519"] ?? "");
  if (!verifyDiscordInteractionSignature(raw, signature, timestamp, publicKeyHex)) {
    sendJson(response, 401, { error: "invalid_signature" });
    return true;
  }
  let interaction: Record<string, any>;
  try {
    interaction = JSON.parse(raw.toString("utf8"));
    if (!interaction || typeof interaction !== "object" || Array.isArray(interaction)) throw new Error("not an object");
  } catch {
    sendJson(response, 400, { error: "invalid_json" });
    return true;
  }
  const route = discordInteractionRoute(interaction);
  if (route === "ping") {
    sendJson(response, 200, { type: 1 });
    return true;
  }
  const origin = route === "hearmeout" ? options.hearMeOutOrigin : options.discordStreamHubOrigin;
  const path = route === "hearmeout" ? "/api/discord/interactions" : "/api/discord-stream-hub/interactions";
  if (!origin) {
    sendJson(response, 200, unavailable(interaction));
    return true;
  }
  try {
    const upstream = await (options.fetchImpl ?? fetch)(new URL(path, origin), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-signature-timestamp": timestamp,
        "x-signature-ed25519": signature,
      },
      body: new Uint8Array(raw),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    response.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
      "content-length": String(body.byteLength),
      "cache-control": "no-store",
    });
    response.end(body);
  } catch {
    if (!response.headersSent) sendJson(response, 200, unavailable(interaction));
    else response.destroy();
  }
  return true;
}

function unavailable(interaction: Record<string, any>): Record<string, unknown> {
  // Autocomplete expects choices, everything else an ephemeral message.
  if (interaction?.type === 4) return { type: 8, data: { choices: [] } };
  return {
    type: 4,
    data: {
      content: "This control is temporarily unavailable. Retry after the service reconnects.",
      flags: 64,
      allowed_mentions: { parse: [] },
    },
  };
}

function readBody(request: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer | string) => {
      const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += part.length;
      if (size > max) {
        reject(new Error("Discord interaction is too large"));
        request.destroy();
        return;
      }
      chunks.push(part);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.byteLength),
    "cache-control": "no-store",
  });
  response.end(body);
}
