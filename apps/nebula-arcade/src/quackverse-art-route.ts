// Donor wire shape from scripts/quackverse-art-rebuild.mjs (chat-tag-new donor):
// GET /api/quackverse/art -> {cards:{[id]:{cardId,name,type,static,hover}}}
// POST /api/quackverse/art/generate {previewOnly,cardIds,customInstructions}
//   -> {results:[{cardId,name,type,prompt,negativePrompt}]}
// POST /api/quackverse/art (x-bot-secret) {cardId,variant:'static',file:{fileName,mimeType,base64}}
// DELETE /api/quackverse/art (x-bot-secret) {cardId,variant:'all'}
// POST /api/quackverse/art/enhance-animate (x-bot-secret) {cardId}
//   -> {success,static:{width,height},hover:{width,height,fps}}
//   Reads the stored master, runs it through the DSH renderer receiver on
//   Node 1 (DISCORD_STREAM_HUB_URL, Bearer DSH_SERVICE_SECRET), and persists
//   the enhanced master + hover GIF back into the art store, so the donor
//   rebuild script's animate step completes instead of hitting a 501.
import type { SQLOutputValue } from "node:sqlite";
export interface QuackverseArtRouteDeps {
  tenantId: string;
  botSecret: string;
  cards: readonly { id: number; name: string; type: string }[];
  art: {
    // The store's list() is built on node:sqlite .all(), which returns generic
    // rows; the handler narrows each field where the rows are consumed.
    list(tenant: string): readonly Record<string, SQLOutputValue>[];
    prompt(cardId: number): { card: { id: number; name: string; type: string }; prompt: string; negativePrompt: string };
    put(tenant: string, cardId: number, variant: string, bytes: Uint8Array): unknown;
    delete(tenant: string, cardId: number, variant: string): boolean;
    get?(tenant: string, cardId: number, variant?: string): { mime: string; bytes?: Uint8Array; url?: string };
  };
  // Test seams; production defaults read the same env the StreamWeaver
  // card-pack client uses to reach DSH on Node 1.
  dshOrigin?: string;
  dshSecret?: string;
  fetchImpl?: typeof fetch;
}
export interface QuackverseArtRouteResult { status: number; body: Record<string, unknown>; }

const ok = (body: Record<string, unknown>): QuackverseArtRouteResult => ({ status: 200, body });
const fail = (status: number, error: string): QuackverseArtRouteResult => ({ status, body: { error } });

export async function handleQuackverseArtRoute(
  deps: QuackverseArtRouteDeps,
  method: string,
  pathname: string,
  headers: Record<string, string | string[] | undefined>,
  body: Record<string, unknown>,
): Promise<QuackverseArtRouteResult> {
  if (method === "GET" && pathname === "/api/quackverse/art") {
    const rows = deps.art.list(deps.tenantId).map((row) => ({
      cardId: typeof row.cardId === "number" ? row.cardId : Number.NaN,
      variant: typeof row.variant === "string" ? row.variant : "",
      mime: typeof row.mime === "string" ? row.mime : "",
      url: typeof row.url === "string" ? row.url : null,
      updatedAt: typeof row.updatedAt === "string" ? row.updatedAt : "",
    }));
    const cards: Record<string, unknown> = {};
    for (const card of deps.cards) {
      const entry = (variant: string) => {
        const row = rows.find((r) => r.cardId === card.id && r.variant === variant);
        return row ? { url: row.url ?? `/api/quackverse/art/canon?cardId=${card.id}&variant=${variant}`, mimeType: row.mime, updatedAt: row.updatedAt } : null;
      };
      cards[String(card.id)] = { cardId: card.id, name: card.name, type: card.type, static: entry("master"), hover: entry("hover") };
    }
    return ok({ cards });
  }
  if (method === "POST" && pathname === "/api/quackverse/art/generate") {
    if (body.previewOnly !== true) return fail(501, "Quackverse art generation runs through StreamWeaver /api/ai/image; this route serves prompt preview only.");
    const ids = (Array.isArray(body.cardIds) ? body.cardIds : []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0).slice(0, 20);
    if (!ids.length) return fail(400, "cardIds is required");
    const extra = typeof body.customInstructions === "string" ? body.customInstructions.trim() : "";
    try {
      const results = ids.map((cardId) => {
        const preview = deps.art.prompt(cardId);
        return { cardId, name: preview.card.name, type: preview.card.type, prompt: extra ? `${preview.prompt} ${extra}` : preview.prompt, negativePrompt: preview.negativePrompt };
      });
      return ok({ results });
    } catch (error) { return fail(400, error instanceof Error ? error.message : "Unknown card"); }
  }
  const secret = headers["x-bot-secret"];
  const authorized = Boolean(deps.botSecret) && secret === deps.botSecret;
  if (method === "POST" && pathname === "/api/quackverse/art") {
    if (!authorized) return fail(401, "x-bot-secret authorization failed");
    const cardId = Number(body.cardId);
    const file = (body.file && typeof body.file === "object" ? body.file : {}) as Record<string, unknown>;
    if (!Number.isSafeInteger(cardId) || cardId < 1 || typeof file.base64 !== "string" || !file.base64) return fail(400, "cardId and file.base64 are required");
    const variant = body.variant === "hover" ? "hover" : "master"; // donor 'static' maps to Apollo 'master'
    try { return ok({ success: true, ...(deps.art.put(deps.tenantId, cardId, variant, Buffer.from(file.base64, "base64")) as Record<string, unknown>) }); }
    catch (error) { return fail(400, error instanceof Error ? error.message : "Upload failed"); }
  }
  if (method === "DELETE" && pathname === "/api/quackverse/art") {
    if (!authorized) return fail(401, "x-bot-secret authorization failed");
    const cardId = Number(body.cardId);
    if (!Number.isSafeInteger(cardId) || cardId < 1) return fail(400, "cardId is required");
    const variants = body.variant === "all" ? ["master", "hover"] : [body.variant === "hover" ? "hover" : "master"];
    return ok({ success: true, deleted: variants.map((variant) => deps.art.delete(deps.tenantId, cardId, variant)) });
  }
  if (method === "POST" && pathname === "/api/quackverse/art/enhance-animate") {
    if (!authorized) return fail(401, "x-bot-secret authorization failed");
    const cardId = Number(body.cardId);
    if (!Number.isSafeInteger(cardId) || cardId < 1) return fail(400, "cardId is required");
    const dshSecret = deps.dshSecret ?? process.env.DSH_SERVICE_SECRET ?? "";
    if (!dshSecret) return fail(503, "Enhance-animate renderer is unconfigured: DSH_SERVICE_SECRET is not set on this node.");
    const dshOrigin = (deps.dshOrigin ?? process.env.DISCORD_STREAM_HUB_URL ?? "https://apollo-node-1.hostless.app").replace(/\/$/, "");
    const fetchImpl = deps.fetchImpl ?? fetch;
    try {
      const current = deps.art.get?.(deps.tenantId, cardId, "master");
      let source: Uint8Array | undefined = current?.bytes;
      if (!source && current?.url) {
        const fetched = await fetchImpl(current.url, { signal: AbortSignal.timeout(30_000) });
        if (!fetched.ok) return fail(502, `Stored master art could not be loaded (${fetched.status})`);
        source = new Uint8Array(await fetched.arrayBuffer());
      }
      if (!source || source.length < 6) return fail(404, "No static master art is stored for this card; upload or generate it first.");
      const rendered = await fetchImpl(`${dshOrigin}/api/internal/quackverse/enhance-animate`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${dshSecret}` },
        body: JSON.stringify({ cardId, sourceBase64: Buffer.from(source).toString("base64") }),
        signal: AbortSignal.timeout(240_000),
      });
      const payload = (await rendered.json().catch(() => ({}))) as Record<string, any>;
      if (!rendered.ok || payload.success !== true || !payload.static?.base64 || !payload.hover?.base64) {
        return fail(502, `Enhance-animate renderer failed (${rendered.status}${payload.error ? `: ${payload.error}` : ""})`);
      }
      deps.art.put(deps.tenantId, cardId, "master", Buffer.from(payload.static.base64, "base64"));
      deps.art.put(deps.tenantId, cardId, "hover", Buffer.from(payload.hover.base64, "base64"));
      return ok({
        success: true,
        cardId,
        static: { width: payload.static.width, height: payload.static.height },
        hover: { width: payload.hover.width, height: payload.hover.height, fps: payload.hover.fps },
      });
    } catch (error) { return fail(502, error instanceof Error ? error.message : "Enhance-animate failed"); }
  }
  return fail(404, "Unknown Quackverse art route");
}
