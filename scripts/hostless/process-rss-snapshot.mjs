import { readFileSync } from "node:fs";
// Shared supervisor RSS snapshot reader: names/numbers only, rebuilt
// field by field so nothing else can ride out a public health surface.
export function readRssSnapshot(path = process.env.APOLLO_PROCESS_RSS_PATH || "/tmp/apollo-process-rss.json") {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.processes)) return null;
    return {
      role: typeof parsed.role === "string" ? parsed.role : null,
      checkedAt: typeof parsed.checkedAt === "string" ? parsed.checkedAt : null,
      totalRssBytes: typeof parsed.totalRssBytes === "number" ? parsed.totalRssBytes : null,
      unknownRssCount: typeof parsed.unknownRssCount === "number" ? parsed.unknownRssCount : null,
      processes: parsed.processes.map((p) => ({
        file: typeof p?.file === "string" ? p.file : null,
        pid: typeof p?.pid === "number" ? p.pid : null,
        rssBytes: typeof p?.rssBytes === "number" ? p.rssBytes : null,
        heapCapMb: typeof p?.heapCapMb === "number" ? p.heapCapMb : null,
      })),
    };
  } catch { return null; }
}
