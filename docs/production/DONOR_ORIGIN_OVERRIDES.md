# Donor origin overrides (production)

Status: non-auth operational hardening. The live code defaults below now
point at Apollo Hostless nodes; the retired Fly donor hosts are gone from
live defaults. Production Hostless nodes may still set the overrides below
for a split deployment.

## Rule

1. Prefer an explicit env override on the Hostless app.
2. Keep HTTPS, credential-free origins only.
3. Do not delete the Fly fallback until the Apollo origin is proven live.

## Overrides

| App / path | Env name | Suggested Apollo value | Code default (fallback) |
|------------|----------|------------------------|-------------------------|
| Nebula Mosaic image generation | `MOSAIC_IMAGE_PROVIDER` | Pollinations direct from Node 2 (no StreamWeaver hop) | `pollinations` |
| Nebula Quackverse art generation | `QUACKVERSE_IMAGE_PROVIDER` (rebuild script) | Pollinations direct from Node 2 (no StreamWeaver `/api/ai/image` hop; that path is not served), x-bot-secret gated, master persisted by Nebula; a named non-pollinations provider is refused, never silently downgraded | `pollinations` |
| HearMeOut Lounge / donor bridge | `HEARMEOUT_DONOR_ORIGIN` | `https://apollo-node-2.hostless.app` (now the code default; `/api/internal/lounge/media` served by Apollo HearMeOut on Node 2) | `https://apollo-node-2.hostless.app` |
| HearMeOut prepared media / voice bridge | `HEARMEOUT_VOICE_BRIDGE_ORIGIN` | Node 2 loopback worker `http://127.0.0.1:3215` (default in start-node) | donor `/watch/youtube/*`, `/voice-bridge`, `/persona` routes in services/hearmeout-voice; retired Fly origin rejected |
| HMO spotlight broadcast | `SPOTLIGHT_ENDPOINT` | DSH community-spotlight on Node 1 when live | `https://apollo-node-1.hostless.app/api/community-spotlight` |
| StreamWeaver card-pack overlay page | `STREAMWEAVER_URL` | `https://apollo-node-2.hostless.app` (now the code default; `/overlay/card-pack` page served by StreamWeaver on Node 2, ingress exact-path exception from the Nebula `/overlay/*` rule) | `https://apollo-node-2.hostless.app` |
| DSH media source origins (card-pack overlay capture) | `DSH_MEDIA_SOURCE_ORIGINS` | extra origins beyond the defaults, comma-separated | Node 1 public origin + `https://apollo-node-2.hostless.app` (StreamWeaver overlay page the DSH renderer fetches) + `https://images.pokemontcg.io` (Pokémon card art in the capture JSON) |
| Nebula Quackverse enhance-animate → DSH | `DISCORD_STREAM_HUB_URL` | `https://apollo-node-1.hostless.app` (now the code default; receiver `/api/internal/quackverse/enhance-animate` served by DSH on Node 1, Bearer `DSH_SERVICE_SECRET` fail-closed, Nebula persists master + hover) | `https://apollo-node-1.hostless.app` |
| StreamWeaver card-pack render → DSH | `DISCORD_STREAM_HUB_URL` | `https://apollo-node-1.hostless.app` (now the code default; receiver `/api/internal/card-pack/render` served by DSH on Node 1, Bearer `DSH_SERVICE_SECRET` fail-closed) | `https://apollo-node-1.hostless.app` |

## Node placement

- **Node 1** — SPMT, SpaceMountain, DSH web: set DSH/spotlight-related overrides here if used.
- **Node 2** — Chat Gateway, StreamWeaver, Nebula: set `STREAMWEAVER_URL` here for Mosaic.

## Verification

After setting an override, confirm the target returns a healthy response on the
expected path before removing the Fly default from source in a later PR.

## Out of scope

Auth, sessions, Turso identity wiring, and XP balance display are intentionally
not covered here.
