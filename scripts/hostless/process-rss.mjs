import { readFileSync } from "node:fs";

// Per-process RSS read-back (step zero, five-node design Revision 2).
// Names and numbers only: service file, pid, RSS bytes, heap cap MB when
// the supervisor set one. No environment, no arguments, no secrets.
// Linux reads /proc/<pid>/status VmRSS; anywhere else the entry reports
// rssBytes null instead of guessing.
export function readProcessRssBytes(pid, readFile = readFileSync) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const status = readFile(`/proc/${pid}/status`, "utf8");
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    return match ? Number(match[1]) * 1024 : null;
  } catch {
    return null;
  }
}

export function heapCapMb(nodeArgs = []) {
  for (const arg of nodeArgs) {
    const match = /^--max-old-space-size=(\d+)$/.exec(arg);
    if (match) return Number(match[1]);
  }
  return null;
}

// entries: [{ file, pid, nodeArgs }] for supervised children. The
// supervisor itself is reported first so the node's total can be summed
// from one line: supervisor + children, each exactly once.
export function processRssSnapshot({ role = null, selfPid = process.pid, selfRssBytes = process.memoryUsage().rss, entries = [], readFile } = {}) {
  const processes = [
    { file: "scripts/hostless/start-node.mjs (supervisor)", pid: selfPid, rssBytes: selfRssBytes, heapCapMb: null },
    ...entries.map(({ file, pid, nodeArgs }) => ({
      file,
      pid: pid ?? null,
      rssBytes: readProcessRssBytes(pid, readFile),
      heapCapMb: heapCapMb(nodeArgs),
    })),
  ];
  const known = processes.filter((p) => typeof p.rssBytes === "number");
  return {
    role,
    checkedAt: new Date().toISOString(),
    processes,
    totalRssBytes: known.length === processes.length
      ? known.reduce((sum, p) => sum + p.rssBytes, 0)
      : null,
    unknownRssCount: processes.length - known.length,
  };
}
