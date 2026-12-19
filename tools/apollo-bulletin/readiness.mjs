export function readinessStatus({
  browserRequired = false,
  browserStarted = false,
  browserStatus = null,
  persistenceRequired = false,
  persistenceAvailable = false,
  persistenceDegraded = false,
  cronRequired = false,
  cronAuthConfigured,
  cronExecutionConfirmed,
  lastCronCompletionAt = null,
  now = Date.now(),
  cronMaxAgeMs = 180_000,
} = {}) {
  const browserAuthenticated = Boolean(browserStarted && browserStatus?.connected && !browserStatus?.loginRequired);
  const persistenceReady = !persistenceRequired || (persistenceAvailable && !persistenceDegraded);
  const cronAge = Number.isFinite(lastCronCompletionAt) ? now - lastCronCompletionAt : Infinity;
  const persistedCompletionFresh = cronAge >= 0 && cronAge <= cronMaxAgeMs;
  const cronProof = cronExecutionConfirmed === true || persistedCompletionFresh;
  const cronCredentialReady = cronAuthConfigured !== false;
  const cronReady = !cronRequired || (cronCredentialReady && cronProof);
  const ready = (!browserRequired || browserAuthenticated) && persistenceReady && cronReady;
  return { ready, statusCode: ready ? 200 : 503 };
}
