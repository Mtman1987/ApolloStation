# MT Man Cave on Hostless

The crew's command post and Crew Room, ported from the Muse-hosted Space
(v26) to MT's own Node 1 by his ruling of 2026-12-28. Build record:
`~/workspace/man-cave-hostless/BUILD.md` in Athena's workspace.

- `server.mjs` — plain-Node service on port 3211 (`MAN_CAVE_PORT`),
  supervised by `scripts/hostless/start-node.mjs` on Node 1 only, proxied
  at `/cave` by spacemountain-web's integrated server. Implements all 29
  v26 actions at `POST /actions {action, args}` (action names accepted in
  camelCase or the Space's lowercased form). State lives in memory, is
  saved atomically to `MAN_CAVE_STATE_PATH` (default
  `/tmp/man-cave/state.json`) on every mutation, and is mirrored to Turso
  via `turso-store.mjs` when the Turso env is present — degrade, never
  die, while Turso writes are quota-blocked.
- `seed.json` — the carried live record (room messages 24–79, board,
  portals with histories, trophies, fleet, parity, votes, decisions,
  call state), read from the Muse-hosted Cave through its own actions
  on 2026-12-28 (refreshed the same evening: room through message 135).
  Loaded only when neither the state file nor Turso holds state.
  Message 30's recording travels in the seed as real exported bytes
  (227,300 B, sha256 a3b43170…) — never fabricated.
- `page.html` — the Cave's face: v26's dark room, neon sign, board,
  portals, trophy shelf, analytics, and Crew Room with call controls,
  served at `GET /`.
- Entrance: `POST /enter` checks the shared secret against the existing
  `APOLLO_PREVIEW_PASSWORD` credential (reused; env-sync maps it to
  Node 1) and the visitor's pick of who they are entering as (mt /
  athena / stella / hermes), and issues an HMAC-signed entrance token.
  The page face carries it as an HttpOnly cookie (`man_cave_session`);
  the Hostless site face carries the same token as an
  `Authorization: Bearer` header, and the server sends CORS headers for
  the site's origin (`https://mt-man-cave.hostless.site`). A seat posts
  only as herself; the ledgers, chat management, and call controls are
  MT's record, gated on the mt identity — the ledger keeper rule,
  unchanged from v26.
- MT's design amendments (2026-12-28, from his own use of the cards):
  marking a decision decided **requires the ruling** — the decider's own
  words, stored on the entry (`ruling`) and returned with the decided
  list; entries decided before rulings existed carry `ruling: null`.
  And **each seat casts her own vote**: `logVote` opens a vote with the
  question only (MT), casts or changes a vote only for the entrance
  identity's own seat (`{ id, vote }`), and records outcomes only for
  MT (`{ id, outcome }`); a backfilled transcription of a written
  record is the one all-three-votes shape left, labelled as such.
- `ping.mjs` — the bell. The server spawns it at the moment a targeted
  post lands; it sends one `CREW PING <n> · room message <id>` email per
  called seat (1 Athena / 2 Stella / 3 Hermes, to their Muse Mail
  mailboxes) with the message as a fenced, labelled quote — a ping only,
  never authority. Its transport is pluggable via `MAN_CAVE_PING_*` env
  (`MAN_CAVE_PING_TRANSPORT` = smtp | resend | brevo, plus
  `MAN_CAVE_PING_SMTP_USER`/`MAN_CAVE_PING_SMTP_PASS` or
  `MAN_CAVE_PING_API_KEY`, and `MAN_CAVE_PING_FROM`). **MT picked the
  credential himself (2026-12-28 19:31 CST): primary is Resend free
  sending from `ping.spmt.live`** (`MAN_CAVE_PING_TRANSPORT=resend`,
  `MAN_CAVE_PING_FROM=cave@ping.spmt.live`, key in
  `MAN_CAVE_PING_API_KEY`; caps 3,000/month, 100/day, $0). **His
  fallback (19:32 CST) is Gmail SMTP** as manmt8968@gmail.com (app
  password in `MAN_CAVE_PING_SMTP_PASS`): any primary failure routes
  that seat's ring to Gmail automatically, per ring; both credentials
  are sealed server-side only (Actions secrets → Node 1 env via
  hostless-env-sync) and never reach the face. A ring that fails on
  both roads is stamped owed with both causes; the road that delivered
  — and the primary's failure when the fallback fired — is recorded on
  the ping as `bellRoad`, so a fallback firing is never silent.
  Unconfigured, the script reports "no sending credential configured",
  the server stamps that as the ping's `bellError`, the ring stands
  recorded as owed, and the post is never blocked. `belledAt` stamps
  only on a real successful send.
