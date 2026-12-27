import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DshCardPackRenderWorker, SqliteDshCardPackRenderStore, type DshCardPackRenderJobV1 } from "./card-pack-render.js";
import { DshMediaSource, DshNebulaFfmpegRenderer, SqliteDshMediaStore } from "./nebula-media-worker.js";

// Legacy donor receiver for StreamWeaver's card-pack client
// (apps/streamweaver/src/automation/card-pack-render-client.ts):
//   POST /api/internal/card-pack/render  { eventId, source, renderUrl, tenantId? }
//   GET  /api/internal/card-pack/render?id=<eventId>
// Both answer { job: { id, status, gifUrl? } } in the donor wire shape.
// Bearer DSH_SERVICE_SECRET is required; with no credential configured the
// route fails closed instead of accepting unauthenticated render work.
// A pending job kicks the existing DshCardPackRenderWorker (same renderer
// and media store the canonical execution worker uses), so the legacy lane
// renders instead of only enqueueing. The canonical execution-job lane is
// untouched and shares the same store/idempotency key (the event id).
export class DshCardPackRenderRoute {
  private kicking = false;
  constructor(private readonly options: {
    store: SqliteDshCardPackRenderStore;
    media: SqliteDshMediaStore;
    serviceCredential?: string;
    publicOrigin: string;
    kick?: () => Promise<unknown>;
  }) {}
  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== "/api/internal/card-pack/render") return false;
    if (!this.options.serviceCredential) { json(response, 503, { error: "card_pack_render_unconfigured" }); return true; }
    if (!authorized(request, this.options.serviceCredential)) { json(response, 401, { error: "card_pack_render_unauthorized" }); return true; }
    try {
      if (request.method === "POST") {
        const body = await readJson(request);
        const eventId = text(body.eventId), source = text(body.source), renderUrl = text(body.renderUrl);
        const tenantId = text(body.tenantId) || tenantFromRenderUrl(renderUrl);
        if (!eventId || !tenantId || (source !== "pokemon" && source !== "quackverse") || !renderUrl) {
          json(response, 400, { error: "card_pack_render_invalid" }); return true;
        }
        const job = this.options.store.create({ id: eventId, tenantId, source, renderUrl });
        if (job.tenantId !== tenantId || job.source !== source || job.renderUrl !== new URL(renderUrl).toString()) {
          json(response, 409, { error: "card_pack_render_conflict" }); return true;
        }
        if (job.status === "pending") this.kick();
        json(response, 200, { job: this.wire(job) }); return true;
      }
      if (request.method === "GET") {
        const id = text(url.searchParams.get("id"));
        const job = id ? this.options.store.get(id) : undefined;
        if (!job) { json(response, 404, { error: "card_pack_render_not_found" }); return true; }
        if (job.status === "pending") this.kick();
        json(response, 200, { job: this.wire(job) }); return true;
      }
      json(response, 405, { error: "card_pack_render_method_not_allowed" }); return true;
    } catch {
      json(response, 400, { error: "card_pack_render_invalid" }); return true;
    }
  }
  private wire(job: DshCardPackRenderJobV1) {
    const gifUrl = job.status === "ready" && job.gif
      ? new URL(`/apps/discord-stream-hub/api/media/${this.options.media.put(job.tenantId, "image/gif", job.gif)}`, this.options.publicOrigin).toString()
      : undefined;
    return { id: job.id, status: job.status, ...(gifUrl ? { gifUrl } : {}) };
  }
  private kick() {
    if (this.kicking || !this.options.kick) return;
    this.kicking = true;
    void this.options.kick().catch(() => undefined).finally(() => { this.kicking = false; });
  }
}

export function createDshCardPackRenderRoute(options: { databasePath: string; media: SqliteDshMediaStore; serviceCredential?: string; publicOrigin: string }) {
  const store = new SqliteDshCardPackRenderStore(options.databasePath);
  const sourceOrigins = [...new Set([
    new URL(options.publicOrigin).origin,
    "https://apollo-node-2.hostless.app",
    // Pokemon card art (pokemon-runtime imageUrl default); without it the
    // renderer silently degrades every card frame to no-art.
    "https://images.pokemontcg.io",
    ...(process.env.DSH_MEDIA_SOURCE_ORIGINS || "").split(",").map((origin) => origin.trim()).filter(Boolean),
  ])];
  const worker = new DshCardPackRenderWorker(store, new DshNebulaFfmpegRenderer(new DshMediaSource(sourceOrigins)));
  const route = new DshCardPackRenderRoute({ store, media: options.media, ...(options.serviceCredential ? { serviceCredential: options.serviceCredential } : {}), publicOrigin: options.publicOrigin, kick: () => worker.runOnce() });
  return { route, close: () => store.close() };
}

function authorized(request: IncomingMessage, credential: string): boolean {
  const header = String(request.headers.authorization || "");
  if (!header.startsWith("Bearer ")) return false;
  const presented = Buffer.from(header.slice(7)), expected = Buffer.from(credential);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}
function tenantFromRenderUrl(renderUrl: string): string {
  try { return text(new URL(renderUrl).searchParams.get("tenant")); } catch { return ""; }
}
function text(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }
async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) { size += (chunk as Buffer).length; if (size > 16_384) throw new Error("body too large"); chunks.push(chunk as Buffer); }
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("body must be an object");
  return parsed as Record<string, unknown>;
}
function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}
