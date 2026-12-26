import { decodeStreamWeaverCardPackEvent, type StreamWeaverCardPackOpenedEventV1 } from "./card-pack-event.js";

// Donor-to-live: the card-pack renderUrl built by buildCardPackRenderUrl /
// buildStreamWeaverCardPackRenderUrl points at /overlay/card-pack on Apollo
// Node 2 (StreamWeaver). Nothing served that path, so it answered 404 and
// the DSH card-pack renderer had no page to capture. This module serves it:
// browsers get the pack-reveal page, and capture=1 returns the JSON card
// list the DSH renderer (DshNebulaFfmpegRenderer.render) fetches from the
// renderUrl. The event payload rides in the URL exactly as the donor
// overlay carried it; decodeStreamWeaverCardPackEvent re-normalizes it, so
// only https card art and bounded text ever reach the page.
export function cardPackOverlayCapture(event: StreamWeaverCardPackOpenedEventV1) {
  return {
    schemaVersion: 1,
    eventId: event.eventId,
    game: event.game,
    username: event.username,
    setName: event.setName,
    cards: event.cards.map((card, index) => ({
      id: numericId(card.number ?? card.id, index),
      name: card.name,
      rarity: card.rarity ?? "common",
      ...(card.imageUrl ? { artUrl: card.imageUrl } : {}),
    })),
  };
}

function numericId(value: string | undefined, index: number): number {
  const parsed = Number.parseInt(String(value ?? "").replace(/[^0-9]/g, ""), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : index + 1;
}

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
}

export function renderCardPackOverlayPage(event: StreamWeaverCardPackOpenedEventV1): string {
  const title = event.game === "quackverse" ? "QUACKVERSE · PACK REVEAL" : "POKÉMON · PACK REVEAL";
  const cards = event.cards.map((card) => {
    const label = [card.number ? `#${card.number}` : "", card.rarity ?? ""].filter(Boolean).join(" · ");
    return `<figure class="card">${card.imageUrl ? `<img src="${esc(card.imageUrl)}" alt="${esc(card.name)}">` : ""}<figcaption>${label ? `<small>${esc(label)}</small>` : ""}<strong>${esc(card.name)}</strong></figcaption></figure>`;
  }).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>body{margin:0;background:#090e21;color:#eef2ff;font-family:system-ui,sans-serif}main{max-width:960px;margin:0 auto;padding:24px}h1{color:#90f1e2;font-size:22px;letter-spacing:.08em;margin:0 0 4px}p{color:#b9c6e8;margin:0 0 18px}.cards{display:flex;flex-wrap:wrap;gap:14px}.card{margin:0;width:198px;background:#172a47;border:1px solid #76ded8;border-radius:12px;overflow:hidden}.card img{display:block;width:100%;height:150px;object-fit:cover}.card figcaption{padding:10px;display:grid;gap:2px}.card small{color:#cfc2ff}</style>
</head><body><main><h1>${esc(title)}</h1><p>${esc(event.username)}${event.setName ? ` · ${esc(event.setName)}` : ""}</p><section class="cards">${cards}</section></main></body></html>`;
}

// Returns null when the event parameter is missing or invalid so the web
// server can answer 400 instead of serving an empty overlay.
export function handleCardPackOverlay(encoded: string | null, capture: boolean): { contentType: string; body: string } | null {
  if (!encoded) return null;
  let event: StreamWeaverCardPackOpenedEventV1;
  try {
    event = decodeStreamWeaverCardPackEvent(encoded);
  } catch {
    return null;
  }
  if (!event.cards.length) return null;
  return capture
    ? { contentType: "application/json; charset=utf-8", body: JSON.stringify(cardPackOverlayCapture(event)) }
    : { contentType: "text/html; charset=utf-8", body: renderCardPackOverlayPage(event) };
}
