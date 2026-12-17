#!/usr/bin/env node
/**
 * Lounge EventSub subscription creation (Lounge parity chunk C) — GATED.
 *
 * Creates the Twitch EventSub webhook subscriptions the Lounge money lane
 * normalizes (apps/discord-stream-hub/src/lounge-money-events.ts):
 * cheer / subscribe / gift / resub / follow / raid / ad-break / online /
 * offline, all pointing at the public webhook:
 *   https://apollo-node-2.hostless.app/api/discord-stream-hub/lounge/eventsub
 * (Node 2 ingress proxies /api/discord-stream-hub/* to the DSH lounge
 * service on Node 1.)
 *
 * Safety gates, in order:
 * 1. Default mode is dry-run: prints the plan, calls nothing that writes.
 * 2. Create mode requires LOUNGE_EVENTSUB_SUBSCRIBE=1 (the workflow sets it
 *    only when MT dispatches mode=create with confirm=CREATE).
 * 3. The webhook lane must already be flipped on
 *    (LOUNGE_EVENTSUB_ENABLED=1 via hostless-env-sync) BEFORE creating:
 *    Twitch immediately POSTs a verification challenge; a gated-off lane
 *    answers 503 and the subscription fails verification.
 * 4. Idempotent: existing enabled subscriptions for the same
 *    type+callback are skipped, never duplicated.
 *
 * Auth: app access token (client_credentials) from TWITCH_CLIENT_ID /
 * TWITCH_CLIENT_SECRET. Some subscription types additionally require the
 * broadcaster to have granted this app the matching user scope
 * (bits:read, channel:read:subscriptions, moderator:read:followers,
 * channel:read:ads) — MT's StreamWeaver broadcaster OAuth covers these.
 * Per-type results are reported; one type failing never hides the rest.
 * Secrets/tokens are never printed.
 */

export const DEFAULT_CALLBACK =
  "https://apollo-node-2.hostless.app/api/discord-stream-hub/lounge/eventsub";
export const DEFAULT_BROADCASTER_LOGIN = "spacemountainlive";

/** Subscription plan: exactly the types normalizeEventSubCard handles. */
export function buildSubscriptionPlan(broadcasterId, callback = DEFAULT_CALLBACK) {
  const id = String(broadcasterId ?? "").trim();
  if (!/^\d+$/.test(id)) throw new Error("broadcasterId must be the numeric Twitch user id");
  const transport = { method: "webhook", callback };
  const broadcaster = { broadcaster_user_id: id };
  return [
    { type: "channel.cheer", version: "1", condition: broadcaster, transport },
    { type: "channel.subscribe", version: "1", condition: broadcaster, transport },
    { type: "channel.subscription.gift", version: "1", condition: broadcaster, transport },
    { type: "channel.subscription.message", version: "1", condition: broadcaster, transport },
    // follow v2: moderator is the broadcaster themself.
    { type: "channel.follow", version: "2", condition: { ...broadcaster, moderator_user_id: id }, transport },
    { type: "channel.raid", version: "1", condition: { to_broadcaster_user_id: id }, transport },
    { type: "channel.ad_break.begin", version: "1", condition: broadcaster, transport },
    { type: "stream.online", version: "1", condition: broadcaster, transport },
    { type: "stream.offline", version: "1", condition: broadcaster, transport },
  ];
}

async function helix(path, { token, clientId, method = "GET", body } = {}) {
  const response = await fetch(`https://api.twitch.tv/helix${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "client-id": clientId,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, ok: response.ok, payload };
}

async function appToken(clientId, clientSecret) {
  const response = await fetch("https://id.twitch.tv/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "client_credentials",
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || typeof payload.access_token !== "string") {
    throw new Error(`Twitch app token request failed (${response.status})`);
  }
  return payload.access_token;
}

async function main() {
  const mode = (process.env.LOUNGE_EVENTSUB_MODE ?? "dry-run").trim();
  const callback = (process.env.LOUNGE_EVENTSUB_CALLBACK ?? DEFAULT_CALLBACK).trim();
  const login = (process.env.LOUNGE_TWITCH_BROADCASTER_LOGIN ?? DEFAULT_BROADCASTER_LOGIN).trim();
  const clientId = (process.env.TWITCH_CLIENT_ID ?? "").trim();
  const clientSecret = (process.env.TWITCH_CLIENT_SECRET ?? "").trim();
  const secret = (process.env.TWITCH_EVENTSUB_SECRET ?? "").trim();

  if (!["dry-run", "list", "create"].includes(mode)) {
    throw new Error(`LOUNGE_EVENTSUB_MODE must be dry-run|list|create, got "${mode}"`);
  }
  if (mode === "create" && process.env.LOUNGE_EVENTSUB_SUBSCRIBE !== "1") {
    throw new Error(
      "Create is gated: set LOUNGE_EVENTSUB_SUBSCRIBE=1 (workflow: mode=create + confirm=CREATE) " +
      "only after LOUNGE_EVENTSUB_ENABLED=1 is flipped on Node 1.",
    );
  }
  if (!clientId || !clientSecret) {
    throw new Error("TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET are required (Actions secrets, names only)");
  }
  if (mode === "create" && secret.length < 10) {
    throw new Error("TWITCH_EVENTSUB_SECRET is missing or shorter than 10 chars (Twitch requires 10-100)");
  }

  const token = await appToken(clientId, clientSecret);
  let broadcasterId = (process.env.LOUNGE_TWITCH_BROADCASTER_ID ?? "").trim();
  if (!broadcasterId) {
    const user = await helix(`/users?login=${encodeURIComponent(login)}`, { token, clientId });
    broadcasterId = String(user.payload?.data?.[0]?.id ?? "");
    if (!broadcasterId) throw new Error(`Could not resolve Twitch login "${login}" (${user.status})`);
  }
  const plan = buildSubscriptionPlan(broadcasterId, callback);
  console.log(`mode=${mode} broadcaster=${login} id=${broadcasterId} callback=${callback}`);

  const existing = await helix("/eventsub/subscriptions?status=enabled", { token, clientId });
  const enabled = Array.isArray(existing.payload?.data) ? existing.payload.data : [];
  const have = new Set(
    enabled
      .filter((sub) => sub?.transport?.callback === callback)
      .map((sub) => `${sub.type}@${sub.version}`),
  );
  console.log(`existing enabled subscriptions for this callback: ${have.size}`);

  let failures = 0;
  for (const item of plan) {
    const key = `${item.type}@${item.version}`;
    if (have.has(key)) {
      console.log(`skip   ${key} (already enabled)`);
      continue;
    }
    if (mode !== "create") {
      console.log(`${mode === "list" ? "absent" : "would-create"} ${key}`);
      continue;
    }
    const created = await helix("/eventsub/subscriptions", {
      token,
      clientId,
      method: "POST",
      body: { ...item, transport: { ...item.transport, secret } },
    });
    const status = created.payload?.data?.[0]?.status ?? "";
    if (created.ok) {
      console.log(`create ${key} -> ${status || created.status} (verification challenge sent to webhook)`);
    } else {
      failures += 1;
      const message = String(created.payload?.message ?? "").slice(0, 200);
      console.log(`FAIL   ${key} -> HTTP ${created.status} ${message}`);
    }
  }
  if (failures) {
    console.log(`${failures} subscription(s) failed — check broadcaster OAuth scopes, then re-run (idempotent).`);
    process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
