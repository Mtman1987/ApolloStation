export function createReadinessProbeCache({ now = () => Date.now(), ttlMs = 10_000 } = {}) {
  if (typeof now !== "function" || !Number.isFinite(ttlMs) || ttlMs < 0) throw new TypeError("Invalid readiness probe cache configuration");
  let cachedAt = -Infinity;
  let cachedValue;
  let pending = null;
  return async function run(probe) {
    if (typeof probe !== "function") throw new TypeError("A readiness probe function is required");
    const current = now();
    if (cachedValue !== undefined && current >= cachedAt && current - cachedAt < ttlMs) return cachedValue;
    if (pending) return pending;
    const operation = Promise.resolve().then(probe).then(value => {
      cachedAt = now();
      cachedValue = value;
      return value;
    });
    pending = operation;
    try { return await operation; }
    finally { if (pending === operation) pending = null; }
  };
}

export function readinessStatus({ browserRequired = false, browserStarted = false, browserSessionReady = browserStarted, browserStateEncryptionConfigured = false, browserStateEncrypted = false, queueStateEncrypted = false, persistenceRequired = false, persistenceAvailable = false, cronRequired = false, cronAuthConfigured = false, cronExecutionConfirmed = false, dispatcherLeaseRequired = false, dispatcherLeaseAvailable = false, taskControlPersistenceRequired = false, taskControlPersistenceReady = false } = {}) {
  const browserStateEncryptionReady = !browserRequired || !persistenceRequired || (browserStateEncryptionConfigured && browserStateEncrypted && queueStateEncrypted);
  const ready = browserStateEncryptionReady && (!browserRequired || browserSessionReady) && (!persistenceRequired || persistenceAvailable) && (!cronRequired || (cronAuthConfigured && cronExecutionConfirmed)) && (!dispatcherLeaseRequired || dispatcherLeaseAvailable) && (!taskControlPersistenceRequired || taskControlPersistenceReady);
  return { ready, statusCode: ready ? 200 : 503 };
}

export function isReadinessResponseReady(path, payload) {
  if (!payload || typeof payload !== "object") return false;
  if (path === "/health/ready") {
    if (payload.live === false || payload.state === "unavailable") return false;
    const baseReady = typeof payload.ready === "boolean"
      ? payload.ready
      : payload.live === true && ["ready", "degraded"].includes(payload.state);
    if (!baseReady || payload.storage?.ready === false) return false;
    // Production Node 1 authentication depends on Turso restoring existing
    // identities and writing new sessions back. A green SQLite probe alone
    // must not mask a failed remote hydrate or write-back.
    if (payload.runtimeMode === "production") {
      const dependencies = new Map((Array.isArray(payload.dependencies) ? payload.dependencies : [])
        .filter(item => item && typeof item.name === "string")
        .map(item => [item.name, item]));
      if (dependencies.get("turso-hydrate")?.state !== "ready" ||
          dependencies.get("turso-sync")?.state !== "ready") return false;
    }
    return true;
  }
  return payload.ready === true;
}

export function isBulletinInfrastructureReady(payload) {
  if (!payload || typeof payload !== "object") return false;
  const browserUsable = payload.browserSessionReady === true ||
    (payload.browserLoginRequired === true && payload.browserSessionReady === false);
  return payload.browserRequired === true &&
    browserUsable &&
    payload.browserHealthy === true &&
    payload.browserStateEncryptionConfigured === true &&
    payload.browserStateEncrypted === true &&
    payload.queueStateEncrypted === true &&
    payload.browserSessionPersisted === true &&
    payload.persistenceRequired === true &&
    payload.persistenceAvailable === true &&
    payload.persistenceReachable === true &&
    payload.cronRequired === true &&
    payload.cronAuthConfigured === true &&
    payload.cronExecutionConfirmed === true &&
    payload.dispatcherLeaseRequired === true &&
    payload.dispatcherLeaseConfigured === true &&
    payload.dispatcherLeaseAvailable === true &&
    payload.taskControlPersistenceRequired === true &&
    payload.taskControlPersistenceReady === true &&
    payload.ownerAuthorizationPolicy === "platform-owner-session";
}

export function hasRecentCronExecution(cronState, now = Date.now(), freshnessMs = 180_000) {
  if (!cronState || typeof cronState !== "object") return false;
  const isFresh = value => {
    const timestamp = Number(value);
    return Number.isFinite(timestamp) && timestamp > 0 && timestamp <= now && now - timestamp <= freshnessMs;
  };
  // Only a persisted successful completion is execution proof. A heartbeat
  // proves that a worker is active, not that the tick finished or its result
  // survived a restart. During a later in-flight tick, retain the prior
  // successful completion until it ages out.
  if (!["completed", "running"].includes(cronState.status)) return false;
  return isFresh(cronState.lastTickCompletedAt);
}
