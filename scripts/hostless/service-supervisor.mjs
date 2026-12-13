import { setTimeout as defaultSetTimeout, clearTimeout as defaultClearTimeout } from "node:timers";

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
} = {}) {
  if (!Array.isArray(services) || typeof spawnImpl !== "function") {
    throw new TypeError("services and spawnImpl are required");
  }
  const children = new Set();
  const restartTimers = new Set();
  const restartAttempts = new Map();
  let stopping = false;

  function stop(code = 0) {
    if (stopping) return;
    stopping = true;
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
    let child;
    try {
      child = spawnImpl(processImpl.execPath, [root ? new URL(file, `file://${root.replace(/\\\\/g, "/").replace(/\\/$/, "")}/`).pathname : file], {
        ...common,
        env: { ...processImpl.env, ...overrides },
      });
    } catch (error) {
      failed(error);
      return;
    }
    children.add(child);
    let handled = false;
    const failed = (error, code) => {
      if (handled || stopping) return;
      handled = true;
      children.delete(child);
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

  processImpl.once("SIGTERM", () => stop(0));
  processImpl.once("SIGINT", () => stop(0));
  for (const entry of services) launch(entry);
  logger.log(`ApolloStation started ${services.length} supervised production services.`);
  return { stop, get stopping() { return stopping; }, children };
}
