export function hasStandaloneMarker(reply, marker) {
  if (typeof reply !== "string" || typeof marker !== "string" || !marker.trim()) return false;
  const expected = marker.trim();
  let fence = null;
  let htmlCodeDepth = 0;
  for (const rawLine of reply.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (fence) {
      const close = line.match(/^(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.character && close[1].length >= fence.length) fence = null;
      continue;
    }
    const openFence = line.match(/^(`{3,}|~{3,})/);
    if (openFence) {
      fence = { character:openFence[1][0], length:openFence[1].length };
      continue;
    }
    const htmlOpens = (line.match(/<(?:pre|code)\b[^>]*>/gi) || []).length;
    const htmlCloses = (line.match(/<\/(?:pre|code)\s*>/gi) || []).length;
    if (htmlCodeDepth > 0 || htmlOpens > 0) {
      htmlCodeDepth = Math.max(0, htmlCodeDepth + htmlOpens - htmlCloses);
      continue;
    }
    if (/^(?: {4,}|\t)/.test(rawLine)) continue;
    if (line === expected) return true;
  }
  return false;
}
