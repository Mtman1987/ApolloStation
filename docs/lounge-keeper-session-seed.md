# Lounge keeper session seed — why, and the exact handoff

## Why the stream stayed down (2026-12-16 night)

The keeper was running the whole time (chained ~5.5 h holds + 6 h cron,
status issue #734). It never relaunched because **Restream rejects password
login from GitHub-runner (datacenter) IPs**: every attempt returned
"An error has occurred. Please try again later." and the keeper sat at
`studio=login_required`, retrying every ~90 s. When the device-browser
Studio tab closed, nothing else held a signed-in session, so Go Live was
never clicked. Helix detection worked (`twitchLive=false` was seen).

## Fix: seed a real signed-in session

The keeper now accepts `RESTREAM_SESSION_STATE`: base64 of a Playwright
`storageState` JSON (`{cookies, origins}`) captured from a browser that is
already signed in to Restream (MT's / the device browser). Only
`*.restream.io` cookies are kept. With the seed, the keeper opens Studio
already signed in — no login form, no Turnstile, no datacenter-IP login
rejection. Password login remains as a fallback, now backoff-throttled
(2 min → 30 min cap) instead of hammering.

Keep-alive while holding: wake lock, `visibilityState` spoof,
anti-backgrounding/throttling Chrome flags, periodic `bringToFront` — the
tab is never treated as idle/discarded (the old apps' "browser never
closes" behaviour). Helix offline + Studio offline → Go Live immediately;
Studio-live-but-Twitch-down → end/restart after 5 min grace. Holds chain
run-to-run even if a hold crashes (`if: always()`), cron backstop 6-hourly.

## Exact MT-approved handoff (one time, then on expiry)

Session cookies are credentials: they go **only** into the Actions secret,
never chat, never a file in the repo, never an artifact (public repo).

1. In a browser signed in to Restream Studio (device browser / MT's),
   export the `restream.io` cookies as Playwright storageState JSON.
   Approved routes, in order:
   a. Muse browser task with a cookie-export capability, value passed
      straight to the sealed-box secret writer (never shown in chat).
   b. MT exports with a cookie-editor extension and pastes into the
      GitHub secret form himself (step 3) — Muse never sees it.
2. Base64-encode the JSON.
3. Set Actions secret **`RESTREAM_SESSION_STATE`** on
   `Mtman1987/ApolloStation` (Settings → Secrets and variables → Actions),
   or via the sealed-box API script pattern already used for
   `RESTREAM_EMAIL`/`RESTREAM_PASSWORD`.
4. Dispatch `lounge-keeper.yml` (dry_run first): log line
   `session-seed {"present":true,"cookies":N}`, then
   `studio=offline|live`, never `login_required`. Issue #734 shows the
   transition.
5. Re-seed when #734 reports `login_required` again (session expiry /
   Restream-side logout). Until seeded, the keeper cannot relaunch —
   manual Go Live from a signed-in Studio tab is the only path.

## Verified status (2026-12-17)

Doc re-verified against `services/restream-control/src/lounge-keeper.js`
and `lounge-keeper.yml`: seed env wiring, restream.io-only cookie
filter, wake-lock/visibility keepalive, login backoff, chained holds +
6 h cron, and issue #734 status reporting are all in place. The one
missing piece is the seed itself: Actions secret
`RESTREAM_SESSION_STATE` does **not** exist yet (93 secrets, name
checked 2026-12-17), so the keeper still cannot relaunch after a drop
and manual Go Live from a signed-in Studio tab is the only path until
MT seeds it (steps above). No code change can substitute for that
signed-in session.

## Known remaining risk

Even signed in, Restream's Studio room (WebRTC) connection was blocked
from the cloud browser earlier ("Unable to connect to the room"). If the
runner hits the same block, Go Live stays disabled and the keeper reports
`studio=unknown`; that would need a residential-IP holder (MT device /
always-on home browser) instead of a runner. The dry-run dispatch after
seeding settles this.


## One-step seeding (2026-12-17, autoclicker fix)

`scripts/lounge/seed-restream-session.py` takes storageState JSON on **stdin
only** (never argv/file/chat), keeps only `*.restream.io` cookies/origins,
sealed-box encrypts, PUTs `RESTREAM_SESSION_STATE`, prints only count/expiry/
presence. Preferred route needs **no MT export**: a Muse browser task in the
already-signed-in cloud browser exports its Restream storageState and pipes it
straight into that script, then dispatches `lounge-keeper.yml` dry_run and
checks `session-seed present:true` + `studio=offline|live` (not
`login_required` / `room_blocked` / `go_live_disabled` — keeper now reports
those distinctly). Restream's public API has no Studio Go-Live endpoint
(events API schedules/controls encoder events only), so the seeded Studio
session + autoclicker remains the min-max route; MT fallback is pasting the
base64 seed into the GitHub secret form himself.
