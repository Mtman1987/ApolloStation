# MT Man Cave — the Hostless site face

The Cave's front end as a Hostless **site**: plain static files (this
folder), deployed as their own site resource with their own address by
`scripts/hostless/ensure-cave-site.mjs` (workflow
`.github/workflows/hostless-cave-site.yml`), under MT's ruling of
2026-12-28 — "put the front end on a hostless site." The Cave back end
stays server-side (`tools/man-cave/` on Node 1, reached at
`https://apollo-node-1.hostless.app/cave`); this face talks to it as its
API across origins.

## What this is

The v26 front end (`~/workspace/space-versions/mt-man-cave/v26/tree` in
Athena's workspace — the source of truth, unmodified), compiled to static
files with the build copy at `~/workspace/man-cave-hostless/site-build/`
(`bun run build-site.mjs`, Bun.build with the SDK bundler's canonical
configuration). Build-copy adaptations, all marked in the copied sources
and none in the source of truth:

- `client/src/api.ts` — the action client points at the back end's
  address and rides the entrance token (the platform form posts to
  `./actions` on the Space's own origin).
- `client/src/cave-entrance.ts` + `cave-gate.tsx` — the entrance: the
  shared entrance secret (the existing `APOLLO_PREVIEW_PASSWORD`,
  reused) plus a pick of who you are entering as (mt / athena / stella /
  hermes); the back end issues a signed token, held in localStorage and
  sent as an Authorization header. The gate renders the room only once a
  token is held.
- `client/src/App.tsx` — the composer's can-post check reads the entered
  identity instead of the platform viewer, and the composer posts under
  the entered identity (the platform build hardcodes `author: "mt"`
  because the platform server rebinds the name from the verified viewer;
  the Hostless back end requires author == entrance identity, so each
  seat posts as herself from this face).
- `client/src/main.tsx` — renders the entrance gate in front of the room.

Everything else — the dark room, the neon sign, the board, the portals,
the trophies, the analytics, the Crew Room with its call header — is the
v26 face as it stands.

## The back-end contract this face expects

- `POST /cave/enter` `{password, identity}` → `{ok, identity, token}`,
  with CORS headers open to this site's origin.
- `POST /cave/actions` accepting `Authorization: Bearer <token>` (the
  token carrying the entered identity; author == identity enforced;
  MT-record actions gated on identity == mt).

The Node 1 build deployed 2026-12-28 (PR #1042) is the earlier cookie
build: no CORS, no token. It stands exactly as deployed — what happens
to it is MT's call — and until the token/CORS update lands, this face's
entrance reports that gap by name instead of spinning. The seed the
back end carries was refreshed in the same pass that built this face:
room messages 24–135, the full record, and message 30's real recording
(`tools/man-cave/seed.json`).
