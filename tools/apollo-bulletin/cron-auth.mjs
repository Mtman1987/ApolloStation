export function resolveCronToken(env = process.env) {
  // Cron is a machine-to-machine boundary. Never reuse an interactive browser
  // or preview password as a scheduler credential.
  return typeof env.APOLLO_BULLETIN_CRON_TOKEN === "string"
    ? env.APOLLO_BULLETIN_CRON_TOKEN.trim()
    : "";
}
