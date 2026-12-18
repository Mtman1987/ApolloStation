# Restream Control Service

**Package:** @spmt/restream-control  
**Location:** services/restream-control  
**Runtime:** isolated Node.js/Express/Playwright service.  
**Intended placement:** private Apollo Node 2 service boundary. It is not a Node 3 service. The Hostless Node 2 supervisor (scripts/hostless/start-node.mjs) launches it — together with the Lounge watchdog (src/watchdog-start.js) — only when the dedicated control credential and the vaulted Restream login secrets are provisioned; see §10 for that composition.

## 1. Responsibility

This service preserves the StreamWeaver Restream browser-control contract:

- GET /restream/status
- POST /restream/start
- POST /restream/reset
- POST /restream/login

It opens the authenticated Restream web UI in a Chromium profile, recognizes only known visible start/stop controls, and performs a controlled start/reset only when automation is explicitly enabled. The login route runs the vaulted-credential sign-in routine (§10) and reports success only when the page is no longer classified login_required.

It is not a general browser automation endpoint. It does not expose screenshots, arbitrary selectors, remote debugging, arbitrary URLs, cookies or profile contents.

## 2. Current integration status

The service implementation and its tests exist. Chat Gateway/StreamWeaver configuration supports RESTREAM_CONTROL_ORIGIN and RESTREAM_CONTROL_CREDENTIAL. The Hostless Node 2 supervisor wiring now exists (§10): the service and the Lounge watchdog are supervised Node 2 processes, gated on their secrets being provisioned, bound to loopback only.

The previous README described a separate Node 3/Oracle deployment. That topology is retired and is not an approved Apollo production target. Do not revive Oracle, Fly, or a third node.

Until the owner rehearsal is complete, keep RESTREAM_AUTOMATION_ENABLED=false and treat the service as unaccepted infrastructure code.

## 3. HTTP contract

- GET /healthz — minimal service health; does not expose browser state or secrets.
- GET /restream/status — requires bearer auth and returns bounded configured/automation/state/recognized-control information.
- POST /restream/start — requires bearer auth and automation enabled; returns success only when the UI is verified live.
- POST /restream/reset — requires bearer auth and automation enabled; holdMs must be an integer from 5,000 to 30,000; returns success only when the UI is verified live.

The API uses a dedicated RESTREAM_CONTROL_CREDENTIAL of at least 32 characters. Comparison is timing-safe. Requests reject redirects and return bounded error messages.

## 4. Runtime configuration

Required:

- RESTREAM_CONTROL_CREDENTIAL — dedicated random 32+ character secret; never reuse SPMT, DSH, StreamWeaver or HearMeOut credentials.
- RESTREAM_PROFILE_DIR — absolute path on a mounted persistent volume.
- RESTREAM_PROFILE_VOLUME_MARKER — marker file required at startup after the mount is verified.
- RESTREAM_TLS_CERT_FILE and RESTREAM_TLS_KEY_FILE — private-CA certificate/key mounted read-only.
- PLAYWRIGHT_EXECUTABLE_PATH — Chromium executable path.
- RESTREAM_AUTOMATION_ENABLED — must remain false until owner-approved rehearsal and explicit release.

Optional:

- RESTREAM_CONTROL_URL — defaults to https://app.restream.io/channel.
- RESTREAM_CONTROL_HOST and RESTREAM_CONTROL_PORT — listener binding, subject to private network policy.

Hostless Node 2 mode (§10) adds:

- RESTREAM_EMAIL / RESTREAM_PASSWORD — the Restream account login, supplied only as vault-injected secrets; enables the login routine and the ephemeral profile mode. Never a repository value.
- RESTREAM_TOTP_SECRET — optional authenticator-app (TOTP) secret for the same login; email/SMS verification is never automated.
- RESTREAM_PROFILE_EPHEMERAL=1 — explicit opt-in to an ephemeral profile (see §5); refused unless the login secrets above are configured.
- RESTREAM_CONTROL_ORIGIN — the watchdog's loopback address for this service (defaults to http://127.0.0.1:3018).

Never log environment values or browser profile content.

## 5. Persistent browser profile

The authenticated Restream profile must live on an encrypted, durable, mounted volume. The process requires an absolute profile path and a marker file that proves the expected mount is present. It creates an exclusive lock to prevent two controllers from using the same profile.

A fresh profile reports login_required until the owner signs in through the approved secure process. In the persistent-volume composition, do not automate login, export cookies, upload the profile, or put profile contents into repository artifacts.

**Owner-directed exception (Hostless Node 2, §10):** Hostless offers no durable volume, so the profile there is ephemeral by platform design. For that composition only, the owner directed automated re-login from vaulted credentials (2026-11-25) as the compensating control: the login routine runs only when the page is already classified login_required, uses only the injected secrets, and never exports or persists the profile anywhere else.

If the process is forcibly killed and a lock remains, first verify no controller is active before removing the lock from the mounted profile. Never delete a lock while Chromium may still be using the profile.

## 6. Network and security

- The service must be reachable only on a private Apollo service network.
- Use HTTPS with a certificate trusted by the Node 2 runtime and a private DNS SAN.
- Do not publish the controller port publicly.
- Do not expose Chromium remote debugging, Xvfb, screenshots, cookies or profile files.
- The browser may navigate only to approved Restream HTTPS hosts.
- Use a dedicated bearer credential and reject redirects.
- Keep automation disabled until owner rehearsal is approved.
- Enforce a single controller per persistent profile.
- Bound request body, action duration, UI waits and response fields.
- Do not allow arbitrary selectors, URL parameters, scripts or browser commands.

## 7. Build and tests

From repository root:

    npm ci
    npm run build
    npm run typecheck
    npm test

Package-local commands:

    npm start --workspace @spmt/restream-control
    npm test --workspace @spmt/restream-control

The package uses Express and Playwright. Chromium and Xvfb are runtime dependencies in the container image. Keep them isolated from the global SpaceMountain shell and Chat Gateway web bundle.

## 8. Performance and lifecycle

- Keep one browser/controller instance per persistent profile.
- Use explicit startup and shutdown handling for Chromium and Xvfb.
- Enforce an exclusive profile lock.
- Avoid opening a new browser for every status request.
- Keep UI polling and visible-button recognition bounded.
- Restart the service only through the supervised Node 2 lifecycle.
- Preserve the profile volume across app replacement; never rely on container-layer storage.

## 9. Integration checklist

- [x] Add the service to the Node 2 supervised process map (Hostless mode, §10) or deploy it as an explicitly private Hostless app.
- [ ] Provide a durable encrypted profile mount and marker (persistent-volume composition only; Hostless mode uses §10 instead).
- [ ] Provide private HTTPS certificate/key and private service DNS (non-loopback binds only; Hostless mode binds loopback).
- [ ] Inject a dedicated 32+ character RESTREAM_CONTROL_CREDENTIAL.
- [ ] Configure StreamWeaver with the private HTTPS origin and credential.
- [ ] Confirm /healthz and authenticated /restream/status.
- [ ] Verify login_required state and owner-controlled sign-in (or the §10 vaulted login routine).
- [ ] Keep automation disabled until owner approves a rehearsal.
- [ ] Verify controlled start/reset and UI state after action.
- [ ] Verify restart, lock cleanup, volume persistence and rollback.
- [ ] Confirm no public listener, debug port, screenshot, cookie or profile leak.

## 10. Hostless Node 2 mode (owner-directed)

The Lounge's original Fly worker held the Restream session in a persistent browser profile and kept the broadcast alive with a 15-second keep-alive loop. Hostless has no durable storage, so this composition adapts that design under the owner's explicit direction (2026-11-25):

- **Supervised, gated startup.** scripts/hostless/start-node.mjs starts this service and the Lounge watchdog on Node 2 only when RESTREAM_CONTROL_CREDENTIAL (32+ characters) and the vaulted RESTREAM_EMAIL/RESTREAM_PASSWORD secrets are all provisioned. Service dependencies and a Chromium executable are provisioned at startup following the scripts/local-browser precedent; any failure defers both processes with a warning and leaves the rest of the node untouched.
- **Loopback only.** The service binds 127.0.0.1 and serves plain HTTP on that loopback bind (every caller — StreamWeaver and the watchdog — is a sibling process on the same node). Non-loopback binds still require the private-HTTPS configuration of §6.
- **Ephemeral profile + automated re-login.** RESTREAM_PROFILE_DIR points into /tmp and RESTREAM_PROFILE_EPHEMERAL=1 records that the profile is expected to be wiped. Whenever the watchdog observes login_required — for any reason; the reason is never inspected — it calls POST /restream/login, and the controller signs in with the injected secrets. Authenticator-app challenges are answered from RESTREAM_TOTP_SECRET. Email/SMS verification codes are never automated: the routine stops, status keeps reporting login_required, and a human completes that sign-in.
- **Watchdog.** src/watchdog.js mirrors the original worker's keep-alive shape: immediate first check, unref'd timer (60s monitor / 15s active), no overlapping checks, 30-second backoff with a warning after a failure. In active mode login_required triggers the login routine and offline triggers POST /restream/start (the Go Live click); in monitor mode (default) it only observes and reports. The watchdog holds no browser and no Restream credentials — only this service's bearer credential.
- **No local rendering.** Nothing in this composition renders or previews the video: the OverlayBay composition is added to Restream as its single browser source and Restream renders, compiles, and transcodes it on its own servers, exactly as in the original design.
- **Shrunk live hold (legacy track replacement).** The controller installs the legacy media observer (`spmt-live` `xbox-worker.cjs`) before Studio scripts run, and once live is verified it shrinks the hold to a 320x180 viewport and detaches only proven-idle media with `replaceTrack(null)`: a disconnected 1280x720 canvas proven static and uniform grey across two samples (the idle placeholder encode), ended fake camera/mic senders, and — only when no live outgoing audio remains — local audio receivers and AudioContexts. A 60-second maintenance tick re-applies this while live and stops itself when Studio leaves the live state; it never launches a browser. Bounded cleanup counts are reported as `optimization` on the authenticated status route. This is what makes the hold fit Node 2's 0.5 vCPU / 896MB free tier alongside the other Node 2 services; no alternative free host is used (the GitHub-runner keeper remains a manual fallback only — runner login is rejected and its WebRTC room is blocked).
- **Arming (monitor by default until the shrunk hold is proven).** `scripts/hostless/start-node.mjs` starts the browser service processes **only** when `RESTREAM_WATCHDOG_MODE=active` **and** `RESTREAM_AUTOMATION_ENABLED=true` are both explicitly set; unset or partial env is the browser-free monitor (observe-only, status in `/tmp/restream-watchdog-status.json`), and the env-sync workflow defaults to `monitor`. Monitor mode never POSTs login/start, so it cannot restart or kill the live Studio session. **Active self-healing is a deliberate owner step:** rehearse while the Lounge can afford a blip — arm active via env-sync, confirm the stream returns after a drop and `/restream/status` reports `optimization` with the idle canvas/fake tracks detached and Node 2 health sustained — then leave it armed. Until that proof, keep monitor. Email/SMS verification during re-login stays human.
