# Apollo Bulletin — retired runtime

Apollo Bulletin's hosted runtime was retired on 2026-12-22 by PR #902. Its source, tests, and Overlay Bay component definitions remain in this repository for preservation and future review, but the Node 1 supervisor does not start `tools/apollo-bulletin/server.mjs`.

**This is not an active production service.** The public `/bulletin/*` proxy and widget definitions are preserved source paths; they must not be treated as proof that the service is running or ready.

## Current operational state

- Node 1 supervisor: Bulletin server is not launched.
- Root `hostless.yaml`: the named `apollo-bulletin-resumer` cron is retained for traceability but must remain `paused` while the service is retired.
- Queue and browser-session source adapters: preserved; no live production persistence or browser session is claimed.
- Readiness: no production Bulletin readiness claim is valid while the supervisor remains retired.
- No deployment, credential provisioning, DNS change, or data migration is implied by this documentation.

Hostless applies embedded cron-job changes only after a successful deployment. A repository change that marks the cron paused is not proof that the live Hostless cron has been paused; the exact Hostless resource state must be inspected separately.

## Historical design (not currently running)

The former design used a Node 1 loopback service on port 3210, with SpaceMountain's integrated server proxying `/bulletin/*`. A single Hostless cron job woke once per minute and asked that service to process at most one due task. Task schedules, continuation state, activity, queue state, and browser storage were intended to use the existing shared Turso database rather than a Hostless volume.

The former browser console used an isolated Chromium context and visible ChatGPT UI. Its intended safeguards included exact `https://chatgpt.com/c/<id>` conversation targeting, preservation of existing drafts, visible/enabled Send verification, bounded continuation cycles, standalone completion markers, and no automatic retry after an uncertain send. These are source-level design intentions, not current live behavior or verified production guarantees.

The old implementation accepted interactive password fallbacks for cron/browser access. Those fallbacks are not an acceptable activation contract. PR #910 contains dormant-source hardening for dedicated cron authentication and durable cron proof, but it is unmerged and does not reactivate the service.

## Requirements before any future reactivation

Reactivation must be a separate, explicitly reviewed change that reconciles all of the following before any deployment:

1. Restore the Bulletin server to the intended Node 1 supervisor and verify loopback port 3210 and the `/bulletin/*` proxy end to end.
2. Require the canonical SPMT platform-owner identity for every task mutation and browser-control API; an unset owner pin must fail closed.
3. Require a dedicated `APOLLO_BULLETIN_CRON_TOKEN`; never fall back to browser-control or preview passwords.
4. Verify the existing Turso credentials have the necessary read/write access without exposing values or changing stored records.
5. Verify queue, activity, dispatcher lease, pause/stop/review signals, and browser storage survive a process restart.
6. Verify Chromium is connected to an approved ChatGPT origin and distinguish browser process readiness from an authenticated ChatGPT login.
7. Persist cron start, heartbeat, success, and failure evidence separately; readiness must require a recent durable successful completion.
8. Verify task state transitions, dispatch receipts, uncertain-send blocking, completion-marker detection, recurring marker rotation, and restart recovery.
9. Verify timezone/DST behavior, API authorization, malformed/oversized request handling, mobile keyboard/accessibility behavior, and failure observability.
10. Pass all required CI checks, inspect the exact Hostless deployment ID through its final state, and perform live endpoint/browser/task verification.

Until those requirements are satisfied, keep the service retired and the Hostless cron paused. Do not infer production readiness from source tests, a root health response, a successful upload, or a queued deployment.
