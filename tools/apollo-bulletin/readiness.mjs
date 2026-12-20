export function readinessStatus({
  browserRequired = false,
  browserStarted = false,
  browserStatus = null,
  persistenceRequired = false,
  persistenceAvailable = false,
  persistenceDegraded = false,
  cronRequired = false,
  cronAuthConfigured = false,
  lastCronCompletionAt = null,
  now = Date.now(),
  cronMaxAgeMs = 180_000,
} = {}) {
  const browserAuthenticated = Boolean(browserStarted && browserStatus?.connected === true && browserStatus?.loginRequired === false);
  const persistenceReady = !persistenceRequired || (persistenceAvailable && !persistenceDegraded);
  const cronAge = Number.isFinite(lastCronCompletionAt) ? now - lastCronCompletionAt : Infinity;
  const persistedCompletionFresh = cronAge >= 0 && cronAge <= cronMaxAgeMs;
  // Readiness is a durable operational claim: an in-memory "tick ran" flag
  // cannot substitute for a persisted completion record.
  const cronReady = !cronRequired || (cronAuthConfigured === true && persistedCompletionFresh);
  const ready = (!browserRequired || browserAuthenticated) && persistenceReady && cronReady;
  return { ready, statusCode: ready ? 200 : 503 };
}
