export function readinessStatus({
  browserRequired = false,
  browserStarted = false,
  browserStatus = null,
  persistenceRequired = false,
  persistenceAvailable = false,
  persistenceDegraded = false,
  cronRequired = false,
  lastCronCompletionAt = null,
  now = Date.now(),
  cronMaxAgeMs = 180_000,
} = {}) {
  const browserAuthenticated = Boolean(browserStarted && browserStatus?.connected && !browserStatus?.loginRequired);
  const persistenceReady = !persistenceRequired || (persistenceAvailable && !persistenceDegraded);
  const cronAge = Number.isFinite(lastCronCompletionAt) ? now - lastCronCompletionAt : Infinity;
  const cronReady = !cronRequired || (cronAge >= 0 && cronAge <= cronMaxAgeMs);
  const ready = (!browserRequired || browserAuthenticated) && persistenceReady && cronReady;
  return { ready, statusCode: ready ? 200 : 503 };
}
