# Lounge money lanes — one-click flips (commercials / EventSub / tips)

The three money lanes already exist and are gated OFF
(`apps/discord-stream-hub/src/lounge-money-events.ts`, Node 1 DSH lounge
service). This doc is the exact flip sequence for each. Nothing here
changes the live stream until a flip is dispatched; every flip is
reversible by dispatching the same workflow with `0`.

## Verified status (2026-12-17, live money state)

`GET https://apollo-node-1.hostless.app/api/discord-stream-hub/lounge/money?tenant=spacemountainlive`

- EventSub: `enabled:false`, `secretConfigured:true` — the existing
  `TWITCH_EVENTSUB_SECRET` Actions secret is present and synced to Node 1.
- Ads: `enabled:false`, `channelTokenConfigured:false`, interval 30 min,
  length 90 s, required scope `channel:manage:ads`.
- StreamElements: `enabled:false`, `tokenConfigured:false`,
  `channelConfigured:false` — no `STREAMELEMENTS_TOKEN` /
  `STREAMELEMENTS_CHANNEL_ID` Actions secrets exist yet (names checked
  2026-12-17; 93 secrets total).

## The flip workflow (all three lanes)

GitHub → Actions → **Hostless env sync only** → Run workflow:

- `node`: `node1`
- `lounge_eventsub_enabled` / `lounge_ads_enabled` /
  `lounge_streamelements_enabled`: `keep` (default, touches nothing),
  `1` (on), or `0` (off)
- `lounge_ads_interval_minutes` / `lounge_ads_length_seconds`: optional,
  blank = keep (defaults 30 / 90; clamped 5–240 / 30–180 in code)

Env sync writes Node 1 runtime env only — no deploy, no stream restart.
Folder deploys do not touch Hostless env, so a flip survives deploys, and
re-dispatching env sync with `keep` never resets a lane. The DSH lounge
process reads env at start, so a flip takes effect on its next restart
(next Node 1 folder deploy, or a Hostless restart of Node 1); verify with
the money-state URL above (`gates.*.enabled`).

## Lane 1 — EventSub (bits / subs / follows / raids / ad-break cards)

Order matters: flip first, subscribe second (Twitch sends a verification
challenge the moment a subscription is created; a gated-off lane answers
503 and verification fails).

1. Prerequisite (MT click): StreamWeaver broadcaster OAuth for
   **spacemountainlive** with the ads/bits/subs scopes — Accounts & Chat →
   link broadcaster → authorize. Subscription types need the matching
   granted scopes (`bits:read`, `channel:read:subscriptions`,
   `moderator:read:followers`, `channel:read:ads`).
2. Flip: env sync `node1`, `lounge_eventsub_enabled=1`. Restart Node 1
   lounge process (or wait for next Node 1 deploy); verify
   `gates.eventSub.enabled:true`.
3. Dry-run: Actions → **Lounge EventSub subscriptions (gated)** →
   `mode=dry-run` — prints the 9-type plan + what already exists.
4. Create: same workflow, `mode=create`, `confirm=CREATE`. Idempotent —
   existing enabled subscriptions for the webhook callback are skipped.
   Webhook: `https://apollo-node-2.hostless.app/api/discord-stream-hub/lounge/eventsub`
   (Node 2 ingress proxies to the DSH lounge service on Node 1, so Node 2
   must be up for delivery; Twitch retries and disables after repeated
   failures — re-run create to revive).
5. Verify: `mode=list` shows all 9 present; a follow/cheer lands as a
   card in the money state `recent` and on the Lounge overlay.

Rollback: env sync `lounge_eventsub_enabled=0` (webhook returns 503;
Twitch eventually disables the subscriptions; re-create after re-flip).

## Lane 2 — Commercial breaks

Ready: scheduler, break card, interval/length env, flip input.
**Blocker (exact):** the scheduler needs a broadcaster OAuth token
carrying `channel:manage:ads` in `TWITCH_ACCESS_TOKEN` plus
`LOUNGE_TWITCH_BROADCASTER_ID`. A static user token expires in hours, so
the durable lane is wiring the StreamWeaver broadcaster OAuth credential
(provider credential store) into the DSH scheduler — that code does not
exist yet, and flipping `lounge_ads_enabled=1` alone is a no-op
(`adsReady:false`, verified in code + live state). Do not flip until the
token lane lands; the flip itself is then one env-sync dispatch.

MT clicks that unblock it: the same broadcaster OAuth in step 1 above
(scopes `channel:manage:ads` + `channel:read:ads` are in the authorize
request before MT authorizes — no re-auth needed later).

Note: `channel.ad_break.begin` EventSub cards (Lane 1) already show a
break card for ads Twitch runs itself (affiliate/partner ad schedule),
independent of this scheduler.

## Lane 3 — StreamElements tips

Ready: 60 s tip polling, card normalization, first-poll seeding (old
tips never replay), flip input, env-sync lines for the two secrets.
**Blocker (exact):** MT's StreamElements account is not connected — no
token/channel id exists anywhere in the system.

MT clicks: StreamElements dashboard → account → API token (JWT) + channel
id → add Actions secrets `STREAMELEMENTS_TOKEN` and
`STREAMELEMENTS_CHANNEL_ID` (Settings → Secrets and variables → Actions;
values never in chat) → env sync `node1`,
`lounge_streamelements_enabled=1` (the same dispatch syncs the secrets)
→ restart Node 1 lounge process → verify
`gates.streamElements:{enabled,tokenConfigured,channelConfigured}` all
true. A test tip then cards within ~60 s.

## Test cards (no flips needed)

Discord-shaped test ingress already exercises the card + Stella reaction
path without touching Twitch ads or StreamElements: `!testevent cheer
500`, `!testevent tip 5`, `!testevent break`, `!bitsleader`.
