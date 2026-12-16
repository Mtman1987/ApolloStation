# Lounge multistream prep (#20) — Restream destinations

Min-max: Restream's servers fan the stream out; the Hostless nodes do zero
extra work. No account changes were made by Wave 2D — these are MT's clicks.

## Free-plan math (verified framing, 2026-12-16)

- Restream Free = **2 channels** total.
- Channel 1 is already Twitch (`spacemountainlive`), fed by the one Lounge
  browser source.
- So Free allows exactly **one** of Kick or YouTube as channel 2 — not both.
  Both at once needs a paid Restream tier (or dropping Twitch, which we
  will not do: it is the Lounge's money-maker).

## MT clicks to add Kick (recommended second channel)

1. Sign in at restream.io with the Lounge Restream account
   (the fresh free account; credentials are sealed in Actions secrets).
2. Open the Lounge Studio/event that is currently streaming to Twitch.
   Do not stop the stream to add a destination if the UI offers
   "Add channel" mid-stream; if it forces a restart, do it during a
   planned Lounge restart window instead.
3. Destinations / Channels → **Add channel** → **Kick**.
4. Authorize with the Kick account that should carry SpaceMountainLive
   (OAuth popup; approve Restream's requested scopes).
5. Confirm the Kick destination is toggled ON for the Lounge event and
   the title reads "SpaceMountainLive Lounge".
6. Verify on kick.com that the channel shows live with Stella/cards,
   then check Twitch is still live. Chat from Kick does not feed Lounge
   commands yet (chat-gateway Kick lane is a separate step).

## MT clicks to add YouTube instead (or later, on a paid tier)

1. Restream → Destinations / Channels → **Add channel** → **YouTube**.
2. Authorize with the Google account owning the SpaceMountainLive
   YouTube channel; approve Restream's scopes.
3. YouTube may require enabling live streaming on the channel first
   (YouTube Studio → Create → Go live; first-time enablement can take
   up to 24h) and a stream title/description + visibility = Public.
4. Toggle the YouTube destination ON for the Lounge event, verify the
   YouTube live page shows the Lounge, and confirm Twitch stayed live.
5. Note: YouTube's 24/7 live limits and copyright scanning apply to the
   music/movie lanes there in a way Twitch VOD rules do not — expect
   claims on !sr songs; the Lounge page itself is unchanged.

## What does not change

- One Restream browser source still renders the Lounge; Hostless only
  serves the page/state. No OBS, no RTMP from the nodes, no new secrets.
- Ads/EventSub/tips gates are independent of destinations.
