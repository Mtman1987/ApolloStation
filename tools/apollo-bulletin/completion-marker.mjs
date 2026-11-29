export function hasStandaloneCompletionMarker(reply, marker) {
  if (typeof reply !== "string" || typeof marker !== "string" || !marker.trim()) return false;
  const expected = marker.trim();
  let fence = null;
  let htmlCodeBlock = false;
  for (const rawLine of reply.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (htmlCodeBlock) {
      if (/<\/(?:pre|code)\s*>/i.test(line)) htmlCodeBlock = false;
      continue;
    }
    if (/^<(?:pre|code)\b/i.test(line)) {
      htmlCodeBlock = !/<\/(?:pre|code)\s*>/i.test(line);
      continue;
    }
    if (fence) {
      const close = line.match(/^(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.character && close[1].length >= fence.length) fence = null;
      continue;
    }
    const open = line.match(/^(`{3,}|~{3,})/);
    if (open) {
      fence = { character: open[1][0], length: open[1].length };
      continue;
    }
    if (line === expected) return true;
  }
  return false;
}
