import { setTimeout as defaultSetTimeout, clearTimeout as defaultClearTimeout, setInterval as defaultSetInterval, clearInterval as defaultClearInterval } from "node:timers";
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { processRssSnapshot } from "./process-rss.mjs";

export function superviseServices({
  services,
  root,
  common,
  spawnImpl,
  processImpl = process,
  logger = console,
  setTimer = defaultSetTimeout,
  clearTimer = defaultClearTimeout,
  restartBaseMs = 1000,
  restartMaxMs = 60000,
  shutdownGraceMs = 8000,
  role = null,
  setIntervalImpl = defaultSetInterval,
  clearIntervalImpl = defaultClearInterval,
  writeFileImpl = writeFileSync,
} = {}) {
  if (!Array.isArray(services) || typeof spawnImpl !== "function") {
    throw new TypeError("services and spawnImpl are required");
  }
  const children = new Set();
  const childMeta = new Map();
  const restartTimers = new Set();
  const restartAttempts = new Map();
  let stopping = false;

  function stop(code = 0) {
    if (stopping) return;
    stopping = true;
    if (rssTimer) clearIntervalImpl(rssTimer);
    for (const timer of restartTimers) clearTimer(timer);
    restartTimers.clear();
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
    const deadline = setTimer(() => {
      for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
      processImpl.exit(code);
    }, shutdownGraceMs);
    deadline.unref?.();
  }

  function launch(entry) {
    if (stopping) return;
    const [file, overrides = {}, policy = {}] = entry;
    const nodeArgs = Array.isArray(policy.nodeArgs) ? policy.nodeArgs : [];
    const child = spawnImpl(processImpl.execPath, [...nodeArgs, resolve(root, file)], {
      ...common,
      env: { ...processImpl.env, ...overrides },
    });
    children.add(child);
    childMeta.set(child, { file, nodeArgs });
    let handled = false;
    const failed = (error, code) => {
      if (handled || stopping) return;
      handled = true;
      children.delete(child);
      childMeta.delete(child);
      if (!policy.restartOnExit) {
        logger.error("Apollo service exited; stopping this node:", file, error?.message || code);
        stop(typeof code === "number" && code !== 0 ? code : 1);
        return;
      }
      const attempt = (restartAttempts.get(file) || 0) + 1;
      restartAttempts.set(file, attempt);
      const delay = Math.min(restartBaseMs * (2 ** (attempt - 1)), restartMaxMs);
      logger.error("Optional Apollo service exited; restarting without stopping the node:", file, error?.message || code, `attempt=${attempt}`, `delayMs=${delay}`);
      const timer = setTimer(() => {
        restartTimers.delete(timer);
        launch(entry);
      }, delay);
      restartTimers.add(timer);
      timer.unref?.();
    };
    child.once("error", error => failed(error));
    child.once("exit", code => failed(null, code));
  }

  // Per-process RSS read-back (step zero): one JSON log line plus a
  // snapshot file the idle ingress can serve, names/numbers only.
  // Interval 0 disables; default five minutes so log volume stays small.
  const rssIntervalMs = Number(processImpl.env?.APOLLO_PROCESS_RSS_INTERVAL_MS ?? 300000);
  const rssSnapshotPath = processImpl.env?.APOLLO_PROCESS_RSS_PATH || "/tmp/apollo-process-rss.json";
  let rssTimer = null;
  const emitRssSnapshot = () => {
    try {
      const snapshot = processRssSnapshot({
        role,
        selfPid: processImpl.pid,
        selfRssBytes: typeof processImpl.memoryUsage === "function" ? processImpl.memoryUsage().rss : null,
        entries: [...children].map((child) => ({
          file: childMeta.get(child)?.file ?? "unknown",
          pid: child.pid ?? null,
          nodeArgs: childMeta.get(child)?.nodeArgs ?? [],
        })),
      });
      try { writeFileImpl(rssSnapshotPath, JSON.stringify(snapshot)); } catch {}
      logger.log(`[process-rss] ${JSON.stringify(snapshot)}`);
    } catch (error) {
      logger.error("[process-rss] snapshot failed:", error?.message || error);
    }
  };
  if (Number.isFinite(rssIntervalMs) && rssIntervalMs > 0) {
    rssTimer = setIntervalImpl(emitRssSnapshot, rssIntervalMs);
    rssTimer.unref?.();
  }

  processImpl.once("SIGTERM", () => stop(0));
  processImpl.once("SIGINT", () => stop(0));
  for (const entry of services) launch(entry);
  logger.log(`ApolloStation started ${services.length} supervised production services.`);
  // First snapshot now, not five minutes in: the idle ingress serves
  // this file, and a fresh node must prove RSS immediately.
  if (rssTimer) emitRssSnapshot();
  return { stop, get stopping() { return stopping; }, children, emitRssSnapshot };
}
