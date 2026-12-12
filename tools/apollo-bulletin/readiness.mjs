export function readinessStatus({ browserRequired = false, browserStarted = false, persistenceRequired = false, persistenceAvailable = false, persistenceDegraded = false } = {}) {
  const persistenceReady = !persistenceRequired || (persistenceAvailable && !persistenceDegraded);
  const ready = (!browserRequired || browserStarted) && persistenceReady;
  return { ready, statusCode: ready ? 200 : 503 };
}
