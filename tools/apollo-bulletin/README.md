# Apollo Bulletin — Personal Overlay Bay preset

Apollo Bulletin is a preset inside the existing SpaceMountain Overlay Bay editor. It is not a second workspace or a standalone task dashboard.

## Use it

1. Open Apollo Workspace → Overlay Bay.
2. Select **Personal** output.
3. Choose **Personal Bulletin** in the editor header. This creates a saved Personal Bulletin scene and selects it for the Personal output.
4. The initial scene stays mostly open: it places small frames for installed Mission Control, StreamWeaver, and Discord Stream Hub apps when those apps are available, plus a Task Queue component.
5. Add other sources from the existing app-frame list or the **Bulletin components** list, then move, resize, layer, lock, hide, duplicate, remove, and save them using the normal Overlay Bay editor.

The preset uses the existing revision-aware workspace scene persistence and Personal overlay output.

## Reusable Bulletin components

The editor exposes these widget sources under **Bulletin components**:

- Task Queue — create tasks and inspect/pause/resume/complete them.
- Active Task — current dispatching, dispatched, and review-waiting work.
- Review Requests — work waiting for explicit owner review.
- Activity Log — recent task lifecycle events.
- Scheduler — scheduled tasks and next run times.
- Task History — completed and uncertain/failed dispatches.

Each component is a normal Overlay Bay widget source with its own renderer URL and saved geometry. The task data remains in the Bulletin service; the scene stores only component configuration and layout.

Installed app frames are populated from the existing SpaceMountain app registry and use each app's registered launch URL. The task component renderer URLs are served from /bulletin/widgets/<component> and use the existing /bulletin/api/tasks service routes. /bulletin itself is only a small handoff page, not the primary dashboard.

## Hostless

Node 1 starts the Bulletin API/renderer on loopback port 3210. SpaceMountain's existing integrated server proxies /bulletin/* to that service. The Personal Overlay output embeds the widget renderers through the existing SPMT output gateway.

The Node 1 app uses one embedded Hostless cron job, `apollo-bulletin-resumer`, configured in the root `hostless.yaml`. It wakes once per minute and asks the existing Bulletin service to process at most one due task. Hostless owns the schedule and run history; task schedules, continuation state, and activity remain in Turso. Do not create a separate Hostless cron job per task. The cron endpoint uses the first nonblank value from `APOLLO_BULLETIN_CRON_TOKEN`, `APOLLO_BROWSER_CONTROL_PASSWORD`, or `APOLLO_PREVIEW_PASSWORD`. The only other session exception is an exact UUID review-capability URL: GET renders a read-only confirmation page, and an explicit POST records the one-shot review signal after the owner confirms. The retired `BOSS_KEY` is never used.

Set `APOLLO_BULLETIN_PUBLIC_URL` to the public Node 1 origin if it differs from the current default. The queue (including task prompts, activity details, completion/review markers, and bearer review URLs), task-control signals, and browser-session persistence use the existing shared Turso database, not a Hostless volume. The queue and Playwright storage state are AES-256-GCM encrypted at rest; only small task-control/review-request signals remain as non-capability metadata. Node 1 accepts `TURSO_DATABASE_URL` or `SHARED_TURSO_DATABASE_URL`, paired with the existing Node 1 writer `NODE1_TURSO_AUTH_TOKEN` (preferred) or the existing shared runtime `TURSO_AUTH_TOKEN` (fallback). The Node 1 token is preferred because the successful seed-promotion workflow used it to apply the 1,958-statement migration; the shared token remains a fallback and must pass the same live write/read checks. The queue and ChatGPT Playwright storage state are encrypted at rest with AES-256-GCM; its HKDF root is the existing Node 1-only `DSH_TURSO_AUTH_TOKEN`, which current Hostless diagnostics confirm is not present on Node 2. Node 2 can read the shared Turso rows but cannot decrypt task prompts, review capabilities, browser cookies, or IndexedDB state. Keep this existing Node 1 credential stable and back it up securely: rotating or losing it makes the encrypted task queue and browser session unreadable. Restore the previous credential before attempting recovery; do not overwrite or delete the encrypted rows. No new secret or Hostless volume is required. The Node 1 process disables its own polling loop when Hostless cron is enabled.

## Deliberate prototype boundary

- The scheduler persists dispatch intent before invoking its adapter and never automatically resends an uncertain dispatch.
- ChatGPT tasks use the dedicated hosted Chromium browser and the visible signed-in ChatGPT UI. The owner signs in through the phone-accessible `/bulletin/browser` console; the worker accepts only exact `https://chatgpt.com/c/<id>` targets, never overwrites a draft, requires a visible enabled Send control, and waits for an assistant response.
- ChatGPT tasks use unique completion and owner-review markers plus a configurable 1–100 cycle limit (default 8). Incomplete responses schedule a continuation after 60 seconds. A completion marker ends the task; an owner-review marker or exhausted cycle budget pauses it. The assistant must not navigate the hosted browser away from its exact conversation to request review; the owner can open the separate review URL from Bulletin. Uncertain sends are never retried automatically.
- The simulator remains a separate safe test destination and does not exercise real ChatGPT delivery.
- The existing repo documents the Apollo-native terminal backend as unfinished. No fake terminal frame or second terminal backend is introduced; the existing Mission Control/operations app frame is reusable, but a real terminal panel still needs the missing backend.
- Ordinary task and browser APIs require the canonical SPMT platform-owner session. A review URL is a random UUID capability and exposes only the task name and review instructions; GET is read-only, while an explicit POST writes a separate one-shot Turso review signal that the active dispatcher consumes without overwriting the queue row. Assistant replies use a separate per-task review marker; the bearer review URL is kept out of ChatGPT prompts, and quoting a URL alone is not a review request. Treat the URL as a secret and do not publish it.
- AI response monitoring is limited to visible assistant-response completion and the unique task completion marker; no private ChatGPT endpoints are used.


## Dedicated ChatGPT browser console

Node 1 exposes the isolated Chromium browser at `/bulletin/browser`. The browser opens `https://chatgpt.com/` and provides a live screenshot, restricted navigation to ChatGPT/OpenAI sign-in domains, click, and text-entry controls. Its Chromium profile is separate from Lounge and all other application browsers.

Node 1 uses the existing shared Turso database for the queue, activity log, task-control signals, and Playwright browser storage state (cookies, local storage, and IndexedDB). The task queue and browser storage state are AES-256-GCM encrypted before they are written to Turso and decrypted only in Node 1 using a key derived from the existing Node 1-only `DSH_TURSO_AUTH_TOKEN`; the derived key is held in a private in-memory field and never returned by health or task APIs. Legacy plaintext queue and browser-state rows are migrated in place before use. If the Node 1-only credential is absent or has changed, queue/browser startup fails closed without clearing the encrypted rows; losing the prior credential permanently would make the encrypted queue and session unrecoverable. Node 1 requires a configured shared Turso database URL and an existing writer credential. The runtime prefers `NODE1_TURSO_AUTH_TOKEN` and falls back to `TURSO_AUTH_TOKEN` only when the Node 1 credential is absent; readiness performs durable write/read/consume, dispatcher-lease, encrypted-queue, and encrypted-session checks and remains unready if a dependency is missing. No Hostless persistent volume or new secret is required.


The integrated gateway requires a canonical SPMT session with `platformOwner: true` for every ordinary Bulletin route; an optional `APOLLO_BULLETIN_OWNER_ACTOR_ID` pin can narrow access further. Exact UUID review-capability GET/POST requests are the sole non-cron exception and are validated again by the Bulletin service; link previews cannot mutate task state. The browser console additionally uses the existing owner HTTP Basic credential (`APOLLO_BROWSER_CONTROL_PASSWORD`); it is designed for mobile use and streams a screenshot with tap/text controls, so no desktop browser extension is required. Use username `owner` and the password configured as `APOLLO_BROWSER_CONTROL_PASSWORD`; if that is not set, the service falls back to `APOLLO_PREVIEW_PASSWORD`. If neither existing credential exists, the console fails closed rather than exposing a logged-in browser publicly. The cron dispatcher reuses the existing credential fallback order (`APOLLO_BULLETIN_CRON_TOKEN`, `APOLLO_BROWSER_CONTROL_PASSWORD`, `APOLLO_PREVIEW_PASSWORD`), skips blank values, and never uses the retired `BOSS_KEY`. Pause/stop requests are stored as separate one-shot Turso control signals so a second Hostless instance can request a control without overwriting the active dispatcher queue. The scheduler defaults wall-clock schedules to `America/Chicago`, persists the IANA timezone, and readiness requires a recent completed cron tick rather than an accepted or still-running request. Unknown task destinations are rejected instead of silently defaulting to live ChatGPT.
