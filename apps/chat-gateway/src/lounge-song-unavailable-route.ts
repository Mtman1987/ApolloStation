// Donor parity: HearMeOut legacy worker POSTs here when a Lounge song
// cannot be prepared (donor StreamWeaver route
// /api/internal/hearmeout/lounge-song-unavailable, formerly on the retired
// streamweaver-new.fly.dev host). Wire shape is copied from the donor
// caller in apps/hearmeout/legacy-worker/src/server.js: POST JSON
// { title } (title sliced to 120 chars), Authorization: Bearer
// <HEARMEOUT_WORKER_CREDENTIAL, the existing Node 2 mapped worker credential>, 10-minute notice throttle on the caller.
// The receiver posts one notice into the Lounge Twitch chat through the
// Chat Gateway egress that already lives in this process.
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export const LOUNGE_SONG_UNAVAILABLE_PATH = "/api/internal/hearmeout/lounge-song-unavailable";
export const LOUNGE_SONG_UNAVAILABLE_THROTTLE_MS = 10 * 60_000;

export interface LoungeSongUnavailableConnectionV1 {
  tenantId: string;
  provider: string;
  connectionId: string;
  channelId: string;
  desired: boolean;
}

export interface LoungeSongUnavailableOptionsV1 {
  /** Existing HEARMEOUT_WORKER_CREDENTIAL. Empty disables the route. */
  secret: string;
  connections: LoungeSongUnavailableConnectionV1[];
  send: (message: {
    schemaVersion: 1;
    tenantId: string;
    provider: "twitch";
    connectionId: string;
    channelId: string;
    text: string;
    idempotencyKey: string;
  }) => Promise<unknown>;
  nowMs?: () => number;
}

export function loungeSongUnavailableText(title: unknown): string {
  const clean = String(title ?? "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  return clean
    ? `🎵 Lounge notice: "${clean}" is unavailable right now, so the Lounge skipped it and kept the music moving.`
    : "🎵 Lounge notice: a requested song is unavailable right now, so the Lounge skipped it and kept the music moving.";
}

export class LoungeSongUnavailableRoute {
  private lastNoticeAt = 0;
  constructor(private readonly options: LoungeSongUnavailableOptionsV1) {}

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== LOUNGE_SONG_UNAVAILABLE_PATH) return false;
    if (request.method !== "POST") { json(response, 405, { error: "method_not_allowed" }); return true; }
    const secret = this.options.secret.trim();
    if (!secret) { json(response, 503, { error: "song_unavailable_notice_not_configured" }); return true; }
    if (!bearerMatches(request.headers.authorization, secret)) {
      json(response, 401, { error: "worker_authorization_failed" });
      return true;
    }
    let body: unknown;
    try { body = JSON.parse(await readBody(request)); }
    catch { json(response, 400, { error: "invalid_json" }); return true; }
    const title = (body as { title?: unknown } | null)?.title;
    const now = this.options.nowMs?.() ?? Date.now();
    if (now - this.lastNoticeAt < LOUNGE_SONG_UNAVAILABLE_THROTTLE_MS) {
      json(response, 200, { ok: true, delivered: false, reason: "throttled" });
      return true;
    }
    const connection = this.options.connections.find(
      (item) => item.desired && item.provider === "twitch" && item.tenantId === "spacemountainlive",
    );
    if (!connection) { json(response, 503, { error: "lounge_chat_egress_unavailable" }); return true; }
    this.lastNoticeAt = now;
    try {
      await this.options.send({
        schemaVersion: 1,
        tenantId: connection.tenantId,
        provider: "twitch",
        connectionId: connection.connectionId,
        channelId: connection.channelId,
        text: loungeSongUnavailableText(title),
        idempotencyKey: `lounge-song-unavailable:${Math.floor(now / LOUNGE_SONG_UNAVAILABLE_THROTTLE_MS)}`,
      });
    } catch {
      json(response, 502, { error: "lounge_chat_send_failed" });
      return true;
    }
    json(response, 200, { ok: true, delivered: true });
    return true;
  }
}

/** Loopback-only listener; the integrated Node 2 host proxies the exact
 * donor path here so the public route keeps its donor shape. */
export function startLoungeSongUnavailableServer(
  route: LoungeSongUnavailableRoute,
  port: number,
): Server {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    route.handle(request, response, url).then((handled) => {
      if (!handled && !response.headersSent) json(response, 404, { error: "not_found" });
    }).catch(() => {
      if (!response.headersSent) json(response, 500, { error: "song_unavailable_notice_failed" });
    });
  });
  server.listen(port, "127.0.0.1");
  return server;
}

function bearerMatches(header: string | undefined, secret: string): boolean {
  const supplied = Buffer.from(header?.startsWith("Bearer ") ? header.slice(7) : "", "utf8");
  const expected = Buffer.from(secret, "utf8");
  return supplied.byteLength === expected.byteLength && timingSafeEqual(supplied, expected);
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > 16_384) { reject(new Error("body too large")); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.byteLength),
    "cache-control": "no-store",
  });
  response.end(body);
}
