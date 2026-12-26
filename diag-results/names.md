# Automation engine restoration — names gate evidence

PR: #921 (branch restore/streamweaver-automation-engine, head 1a04674ea4589e1d7a96cc75e7faff61145b46fd)
Base: main ed429703f1ec2a2e249a39fb5ecc12d67b9b075c

## Method
The GitHub Actions log download is not reachable through the crew API road
(the surrogate refuses the redirect to the signed log URL), so the gate was
run as a same-environment A/B: the full offline suite
(node --import ./scripts/offline-network-guard.mjs --test tests/*.test.mjs)
was executed locally twice in an identical mirror — once with the three
modified StreamWeaver files at main's versions and the new test removed
(main side), once with the PR branch content (branch side).

## Numbers
- Main side:  1,953 tests, 1,746 pass, 206 fail, 1 skipped.
- Branch side: 1,955 tests, 1,748 pass, 206 fail, 1 skipped.
- Delta: exactly +2 tests / +2 passes — the two new tests in
  tests/streamweaver-automation-engine.test.mjs, both passing.
- Failing-name sets: byte-identical between the two runs (diff empty,
  207 unique failing names each side; the local mirror adds
  environment-only failures on BOTH sides equally — missing
  spacemountain-web build and browser/tooling files).
- CI baseline check: all 39 names in diag/crew-seats-entry-names
  diag-results/names.md (2,106 tests / 39 fail, real CI) are contained in
  the branch-side failing set (comm subset check: 0 missing).
- Focused StreamWeaver parity list (28 files from
  streamweaver-parity-validation.yml): main side 95 pass / 9 fail,
  branch side 95 pass / 9 fail, same names.
- tests/streamweaver-provider-runtime.test.mjs: main side 4 pass / 3 fail,
  branch side 4 pass / 3 fail, same names (the 3 are the local mirror's
  extra-consumer artifact, reproduced on unmodified main code).

## Branch-side failing names (local A/B run)
Apollo parity inventory validates and reports all five workstreams
Apollo starts as a parallel protected release with Blue production authority
Blue cannot be retired before production has moved
Chat Gateway delivers durable normalized history through the authenticated Commlink API
ChatTag is the confirmed read-only Nebula Arcade donor in both evidence workflows
Commlink account mail is user-private, idempotent, readable, and restart durable
Commlink sends and receives through the same named room without a second user or public delivery
Commlink, notifications, signed webhooks and Stellar Core metadata use scoped public operations
DM !img generates + archives, !img alone replies gallery URL
DSH active selectors publish calendar and application embeds into a chosen room without a Discord account
DSH read-only selectors publish calendar and application embeds into a chosen room without a Discord account
DSH showcase ingress stores featured card for overlay rotation
Discord application buttons, forms and submission use the live interaction handler with isolated records
Discord creates and edits the real calendar embed without duplicate room/message creation
Discord invite endpoint returns the exact welcome embed contract for SpaceMountain
Green authority cannot be assigned in shadow mode even with global permissions
HearMeOut capability ledger reports P0 gaps and preserves unverified status
Hostless Node 1 and Node 2 verify the same canonical Turso database URL
Hostless Node 2 discovers provider connections from SPMT instead of an Actions registry secret
Hostless deploy uses a focused Node 1 and Node 2 build graph
Hostless recovery release keeps bounded polling, parallelizes independent nodes, and probes recovery routes safely
Hostless release refuses deployment until every recovered JSON source document is staged
Nebula provider routes PixelBattle Mosaic chat commands into durable channel state
Nebula's visible app response exposes the running build for release verification
Node 1 disables optional Stellar Chat when its existing worker credential is absent
Node 2 empty Nebula registry exports separate GitHub environment lines
Node 2 fast deploy copies the canonical Discord bot token into the Chat Gateway runtime
Node 2 fast deploy persists the mapped Discord bot token to Hostless
SPMT community directory is tenant scoped, paged, credential free and excludes revoked links
SPMT gives HearMeOut its own minimal worker identity and accepts its actual readiness report
SPMT gives Nebula app events, XP, runtime and job scopes without provider grants
SPMT grants the DSH worker provider grants, Simulation Room events, jobs, and runtime reporting
SPMT grants the supervised StreamWeaver identity only its required runtime scopes
SPMT issues provider grants only to an installed scoped service and never exposes them to a human session
SPMT owns encrypted refresh, tenant isolation, and service-only authentication recovery
SPMT service exposes lightweight live/readiness and rejects malformed JSON
SQLite usage ledger persists, isolates tenants, and rejects conflicting replays
SpaceMountain base host cannot render private first-party app surfaces
Sprite network policy allows the production read source but remains deny-by-default
Stella uses one metered durable job path for hosted Qwen and eligible Companion routing
Stellar privacy minimizes raw content, exports only the caller, and deletes only the caller
StreamWeaver presentations execute through Stellar with private prompts and two-tenant memory isolation
a canary cannot gain authority before proof or while live mutation is disabled
a named room is created without previewing a command, then independently routes headpat, boop, games and Discord
a new supervised cohort rotates the durable Stellar worker credential
a service can read only the cross-owner execution jobs it requested
actual TikTok ingestion API requires the gateway service and both tenant installs
adult DM !img acks queue, returns unblocked, posts image when done
adult toggle from web process persists across messages (no reset/clobber)
an input queued before room deletion cannot recreate the deleted room
animated Discord showcase contains all 20 fallback frames at the improved doubled timing
async DSH Lounge overlay reads shared state, Stella host, avatar and broadcast records
authenticated Commlink ingestion emits one metadata event and feeds DSH through SDK pagination
authenticated correction API revises featured chat and rejects human or cross-tenant mutations
browser automation has one Playwright runtime and no Puppeteer package dependency
calendar modal submissions update the same room message through the SDK and actual Discord handler
canonical billing manifest keeps approved affordable prices and launch caps in one file
canonical image suite actions derive publication permission and simulation cannot request it
canonical joins, role changes, renames and unlinks feed the running monitor and partner calendar across restart
capability wiring manifest covers every first-party owner and makes cutover state explicit
client retries Discord 429 with retry_after instead of failing load
combined hybrid exposes separate, role-pinned Node 1 and Node 2 launchers
commlink opens without a catalog card and background polling cannot reset an open app
common ingress routes current Green apps to their owning supervised processes
community invite preserves the tenant owner and joins only the separately verified member
content snapshot recognizes only a visible enabled send control plus composer as idle
content snapshot treats hidden controls as absent and unknown idle state as ambiguous
content submission enables a disabled empty-composer Send control, then clicks exactly once
content submission refuses hidden send controls and exact-URL mismatches
content submission refuses to click if Send remains disabled after the prompt is filled
content submission refuses to replace an existing unsent composer draft
current Green app surfaces are owned by their app packages rather than SpaceMountain
custom art migration rejects path escape and preserves binary content
deleting any cutover gate cannot unlock a canary
deleting any required public gate cannot unlock public exposure
development usage crosses a persisted cap without resetting accounting or upgrading the plan
dials stay gentle: grayscale maps, no hue grade (Bailey ghosting fix)
empty composer is idle when the visible Send control is disabled until text is entered
env sync + folder deploy carry LiveKit and voice deps to node2
every executable integration names Nebula Arcade as the sole current owner
execution jobs meter once, reject embedded secrets, fence workers, and expose truthful progress
existing tenant without installs is backfilled on installs load, disabled stays disabled, repeats write nothing
explicit complete proof permits a bounded canary without public shell exposure
extension manifest is valid and only grants ChatGPT host access
extension scripts parse
failing tests:
fresh tenant registration installs the active first-party catalog apps
gallery recovery scan re-archives missing items, nav toggle, tombstones stick
gateway consumer persists summon scope and invokes the configured persona with stable job identity
gauge allocations can be released while monthly counters cannot
guest movie search and explicit selection cross real SPMT jobs without creating an HMO room or playing on search
human login and confidential OAuth preserve state, exact redirect, userinfo and one-time code semantics
input retries stay in one room and deleting a room starts with clean test state
lean voice worker: bridge+persona only, no Twitch/Chromium/ffmpeg deps
legacy tenant totals migrate without being attributed to a real user
live provider ingress runs installed StreamWeaver bundles into shadow rooms only
live replacement cannot claim readiness while production blockers remain
live-slice rehearsal is structurally valid, mirror-free, non-mutating, and truthfully blocked
lounge overlay inline script parses after template rendering
manual donor inventory uploads every REA and generated port-brief artifact as a separate path
mod control commands forward to Node 1 media ingress, ignore keeps mention id
mounted Discord requests create canonical durable jobs and update the same public Activity without web login
native and donor buttons use actual SPMT onboarding with the signed actor and private setup URL
nightly donor matrix also prepares and uploads the review-only port brief
null public gates fail closed without crashing the audit
one-time Companion bootstrap creates a tenant-scoped revocable worker and carries a MountainView command end to end
owned-card download uses a bounded canonical PNG request and collection exports stay user-scoped
owner DM reply is an embed POST then control-strip PATCH, no components
owner DM uses Apollo Stellar invocation and sends its completed result into the DM
owner-granted StreamWeaver automation reaches only its paired Companion and honors revocation
owner-published room personas use real instructions, viewer billing and no private memory; withdrawal stops new calls
paid Companion work is unmetered locally but Free remains fair-use bounded
paid Companion-local jobs remain unmetered against hosted caps while still appearing in Account usage
personal usage is derived from the signed-in user and cannot be queried for another member
preflight blocks work before a hard cap and consumption is replay safe
primary labels and global Green authority cannot bypass unfinished cohorts
priority suite-action jobs use the configured hosted target
private !vid: still -> Wan -> clip embed + gallery, honest quota ack
private Adult ON: !vid and !mimic gated, Space never called
product-web crossOriginApi lanes pass preflight + CORS for static origins only
production app launch defaults to SpaceMountain while the SPMT bridge stays on its identity origin
provider identity HTTP adapter shares the real SPMT port without breaking existing routes
public !mimic: standard-only, self-cleaning ack, clip to public gallery
public API and SDK carry one metered job through create, lease, progress, completion, isolation, and restart
public OAuth client requires PKCE S256 and preserves tenant membership
public control strip has GIF + trash only, never adult
public device inventory is private to the authenticated user
public exposure fails closed while any preview gate is pending
public output synthesizes the populated 24/7 Lounge scene when no scene is saved/active
public setup choices expose exactly the SpaceMountain invite and existing-member DM reset
public trigger sweeps commands/persona names, guild only, no lounge theft
reconciling the seats again on the same database preserves live seat access
registered StreamWeaver widgets render and poll through real opaque grants and revoke immediately
research crosses the SDK and canonical jobs, while explicit private memory overrides a remembered persona
resolveShownGif falls back past a deleted slot message (toggle-on 404)
retired Green mode requires the retirement permission too
retirement cannot stop a cohort still served by Blue even after another app moves
retiring an already migrated app preserves its serving Green replacement
room input identity and tenant come from authentication and reserved worker capability cannot be forged
seat credentials reconcile one allow-listed identity per seat, pinned to the owner tenant
service-scoped account provisioning creates app-owned identity and login routes it to first-time setup
shadow mode can never emit side effects
shared app UI can organize dense navigation into collapsible groups
simulation input completes a branched flow after a durable wait without another button press
standalone keeper app is wired as its own dormant role on Account 1
static lounge scene shell replicates OverlayBay geometry and retry contract
supervised Chat Gateway validates and authenticates the separate StreamWeaver runtime
targeted REA analysis validates its streamed JSON artifact
tests/apollo-bulletin-browser-sim.test.mjs
tests/apollo-bulletin-hosted-worker.test.mjs
tests/apollo-bulletin-overlay.test.mjs
tests/apollo-work-resumer-guard.test.mjs
tests/apollo-work-resumer-logic.test.mjs
tests/apollo-work-resumer-queue.test.mjs
tests/apollo-work-resumer-scheduler.test.mjs
tests/apollo-work-resumer-state.test.mjs
tests/apollo-worker-recovery.test.mjs
tests/app-code-parity-completion.test.mjs
tests/app-user-facing-controls.test.mjs
tests/avatar-studio-integration.test.mjs
tests/avatar-studio.test.mjs
tests/bounded-app-product-ui.test.mjs
tests/browser-session-persistence.test.mjs
tests/discord-interactions-router.test.mjs
tests/ecosystem-shell-enhancements.test.mjs
tests/first-party-app-focused-ui.test.mjs
tests/hearmeout-discord-request-origin.test.mjs
tests/hearmeout-room-player-browser-workflow.test.mjs
tests/linked-provider-recovery-http.test.mjs
tests/live-counterpart-catchup.test.mjs
tests/live-source-slices.test.mjs
tests/node2-cross-origin-app-frame.test.mjs
tests/product-ui-parity.test.mjs
tests/provider-account-linking.test.mjs
tests/runtime-fleet-policy.test.mjs
tests/shared-media-assets.test.mjs
tests/spacemountain-bounded-app-pages.test.mjs
tests/spacemountain-browser-bare-imports.test.mjs
tests/spacemountain-browser-module-graph.test.mjs
tests/spacemountain-egg-completion-retry.test.mjs
tests/spacemountain-entrance-origin.test.mjs
tests/spacemountain-overlay-proxy.test.mjs
tests/spacemountain-web.test.mjs
tests/streamweaver-media-counterpart.test.mjs
tests/twitch-bot-oauth.test.mjs
tests/workspace-consolidation.test.mjs
tests/youtube-oauth.test.mjs
the canonical suite-action MCP tool derives routing and human authority server-side
the next canary advances through the existing order and ends when every app is primary
the public SPMT adapter preserves user, conversation, metering, and stable delivery identity
the real Stella route reaches Free-plan warning and hard-stop boundaries
the rocket rail overlays full-width app surfaces and resets its geometry on toggle
truthy strings, missing switches, and automatic promotion fail closed
turso hydrate defers the XP ledger to a background fill by default
typed studio input reaches real StreamWeaver, HearMeOut, Tag, Bingo and Quackverse handlers through SDK/API/jobs
verified provider conflicts do not merge people, and changed links invalidate old community tickets
versioned StreamWeaver persona settings migrate once, survive restart, and remain tenant isolated
video/GIF attachment converts+saves only, even Adult ON, no AI call
voice worker exposes direct VC speech and gateway routes VC text to it
voice worker is loopback, credential-authed, lazy-loaded
wan !mimic: driving video + reference image mapped by name, defaults kept
wan !vid: schema-mapped inputs, upload, queue SSE, mp4 download
wan adult routes only to MT private Space when configured
wan quota exhaustion is honest, legacy queue protocol still works
warning thresholds fire at 70, 90, and 100 percent
without a seat credential the seat identity does not exist
worker readiness expires closed and never survives a missed heartbeat
