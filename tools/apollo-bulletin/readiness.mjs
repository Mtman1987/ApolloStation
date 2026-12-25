export function readinessStatus({
  browserRequired = false,
  browserStarted = false,
  persistenceRequired = false,
  persistenceAvailable = false,
  persistenceDegraded = false,
  cronRequired = false,
  cronCredentialConfigured = false,
  lastCronSuccessAt = null,
  now = Date.now(),
  cronMaxAgeMs = 3 * 60_000,
} = {}) {
  const persistenceReady = !persistenceRequired || (persistenceAvailable && !persistenceDegraded);
  const cronAge = lastCronSuccessAt == null ? Infinity : now - Number(lastCronSuccessAt);
  const cronReady = !cronRequired || (
    cronCredentialConfigured && Number.isFinite(cronAge) &&
    cronAge >= 0 && cronAge <= cronMaxAgeMs
  );
  const ready = (!browserRequired || browserStarted) && persistenceReady && cronReady;
  return { ready, statusCode: ready ? 200 : 503 };
}
