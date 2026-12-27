import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DshMediaSource, DshNebulaFfmpegRenderer } from "./nebula-media-worker.js";
import { renderDshQuackverseArt, type DshQuackverseArtRendererV1 } from "./quackverse-art.js";

// Legacy donor receiver for Nebula's Quackverse enhance-animate lane:
//   POST /api/internal/quackverse/enhance-animate  { cardId, sourceBase64 }
//   -> { success, static:{width,height,mimeType,base64},
//        hover:{width,height,fps,mimeType,base64} }
// The donor route on Nebula (POST /api/quackverse/art/enhance-animate) owns
// the art store; this receiver only runs the existing DSH ffmpeg renderer
// (the same enhanceAndAnimate the canonical execution worker uses) and hands
// the bytes back for Nebula to persist as master + hover. Bearer
// DSH_SERVICE_SECRET is required; with no credential configured the route
// fails closed instead of accepting unauthenticated render work.
export class DshQuackverseEnhanceRoute {
  constructor(private readonly options: {
    serviceCredential?: string;
    renderer?: DshQuackverseArtRendererV1;
  }) {}
  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== "/api/internal/quackverse/enhance-animate") return false;
    if (!this.options.serviceCredential) { json(response, 503, { error: "quackverse_enhance_unconfigured" }); return true; }
    if (!authorized(request, this.options.serviceCredential)) { json(response, 401, { error: "quackverse_enhance_unauthorized" }); return true; }
    if (request.method !== "POST") { json(response, 405, { error: "quackverse_enhance_method_not_allowed" }); return true; }
    try {
      const body = await readJson(request);
      const cardId = Number(body.cardId);
      const sourceBase64 = typeof body.sourceBase64 === "string" ? body.sourceBase64 : "";
      if (!Number.isSafeInteger(cardId) || cardId < 1 || !sourceBase64) {
        json(response, 400, { error: "quackverse_enhance_invalid" }); return true;
      }
      const source = Buffer.from(sourceBase64, "base64");
      if (source.length < 6 || source.length > 50 * 1024 * 1024) {
        json(response, 400, { error: "quackverse_enhance_invalid" }); return true;
      }
      const renderer = this.options.renderer ?? new DshNebulaFfmpegRenderer(new DshMediaSource([]));
      const rendered = await renderDshQuackverseArt(renderer, source);
      json(response, 200, {
        success: true,
        cardId,
        static: { width: rendered.master.width, height: rendered.master.height, mimeType: rendered.master.mimeType, base64: Buffer.from(rendered.master.bytes).toString("base64") },
        hover: { width: rendered.hover.width, height: rendered.hover.height, fps: rendered.hover.fps, mimeType: "image/gif", base64: Buffer.from(rendered.hover.bytes).toString("base64") },
      });
      return true;
    } catch (error) {
      json(response, 502, { error: "quackverse_enhance_failed", message: error instanceof Error ? error.message : "render failed" });
      return true;
    }
  }
}

function authorized(request: IncomingMessage, credential: string): boolean {
  const header = String(request.headers.authorization || "");
  if (!header.startsWith("Bearer ")) return false;
  const presented = Buffer.from(header.slice(7)), expected = Buffer.from(credential);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}
async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) { size += (chunk as Buffer).length; if (size > 70 * 1024 * 1024) throw new Error("body too large"); chunks.push(chunk as Buffer); }
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("body must be an object");
  return parsed as Record<string, unknown>;
}
function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}
