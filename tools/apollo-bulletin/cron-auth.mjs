export function resolveCronToken(env = process.env) {
  // Cron is a machine-to-machine boundary. Never reuse interactive preview
  // or browser-control credentials for scheduled dispatch.
  return typeof env.APOLLO_BULLETIN_CRON_TOKEN === "string"
    ? env.APOLLO_BULLETIN_CRON_TOKEN.trim()
    : "";
}
