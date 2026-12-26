// Donor wire shape from scripts/quackverse-art-rebuild.mjs (chat-tag-new donor):
// GET /api/quackverse/art -> {cards:{[id]:{cardId,name,type,static,hover}}}
// POST /api/quackverse/art/generate {previewOnly,cardIds,customInstructions}
//   -> {results:[{cardId,name,type,prompt,negativePrompt}]}
// POST /api/quackverse/art (x-bot-secret) {cardId,variant:'static',file:{fileName,mimeType,base64}}
// DELETE /api/quackverse/art (x-bot-secret) {cardId,variant:'all'}
// POST /api/quackverse/art/enhance-animate: donor DSH renderer not in Apollo
// inventory, returns plain 501 instead of pretending success.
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
  };
}
export interface QuackverseArtRouteResult { status: number; body: Record<string, unknown>; }

const ok = (body: Record<string, unknown>): QuackverseArtRouteResult => ({ status: 200, body });
const fail = (status: number, error: string): QuackverseArtRouteResult => ({ status, body: { error } });

export function handleQuackverseArtRoute(
  deps: QuackverseArtRouteDeps,
  method: string,
  pathname: string,
  headers: Record<string, string | string[] | undefined>,
  body: Record<string, unknown>,
): QuackverseArtRouteResult {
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
    return fail(501, "Enhance-animate DSH renderer is not ported to Apollo yet; use --no-animate.");
  }
  return fail(404, "Unknown Quackverse art route");
}
