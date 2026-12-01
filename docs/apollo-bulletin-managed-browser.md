# Apollo Bulletin hosted ChatGPT browser

Apollo Bulletin uses its existing Node 1 Playwright/Chromium worker. It never attaches to, shares, or takes control of the Lounge browser. The owner uses the Apollo console from a phone; no desktop extension is required.

## Persistence

No Hostless volume is used. The task queue (including prompts, activity details, completion/review markers, and bearer review URLs) and Playwright browser storage state (cookies, local storage, and IndexedDB) are stored in the existing shared Turso database. Both sensitive rows are encrypted with AES-256-GCM before they are written; only task-control/review-request signals containing task IDs and action timestamps remain as non-capability metadata. The encryption key is derived with HKDF from the existing Node 1-only `DSH_TURSO_AUTH_TOKEN`; current Hostless environment metadata confirms that variable is present on Node 1 and absent on Node 2. Node 2 can read the shared Turso rows but cannot decrypt task prompts, review capabilities, or the ChatGPT session. The derived key remains private to the store instance and is never returned by health or task APIs. Keep the Node 1-only DSH token stable and back it up securely. Rotating or losing it makes both the encrypted task queue and browser session unreadable; restore the prior token before attempting recovery. Do not delete or overwrite the encrypted rows. Permanent loss of the prior token would make those encrypted records unrecoverable. No new secret is created. A single embedded Hostless cron job, configured in `hostless.yaml`, wakes every minute and processes at most one due task. The Hostless app's in-process polling loop is disabled in production; Hostless owns the schedule and run history. This is one dispatcher for the queue, not one cron job per task.

Node 1 requires:
- `TURSO_DATABASE_URL` or `SHARED_TURSO_DATABASE_URL`
- `TURSO_AUTH_TOKEN` (preferred existing Hostless runtime credential) or `NODE1_TURSO_AUTH_TOKEN` (fallback; the live write probe returned `SQL write operations are forbidden` for both node-scoped GitHub tokens)

Node 1 sets `APOLLO_BULLETIN_REQUIRE_TURSO=1` and fails closed if those settings are missing. The cron command calls `/bulletin/api/cron/tick` using the existing credential fallback order: `APOLLO_BULLETIN_CRON_TOKEN`, `APOLLO_BROWSER_CONTROL_PASSWORD`, then `APOLLO_PREVIEW_PASSWORD`. Do not introduce a new secret or use the retired `BOSS_KEY`. Every ordinary Bulletin route requires an authenticated SPMT session whose canonical identity check returns `platformOwner: true`; an optional `APOLLO_BULLETIN_OWNER_ACTOR_ID` pin can further restrict that owner session, but is not required for owner-only access. Readiness reports the policy name and whether an optional pin is configured, never its value. The dispatcher uses an atomic Turso lease and reloads persisted queue state before each tick; startup/dispatch recovery marks interrupted sends uncertain rather than retrying. Weekly/monthly and `datetime-local` one-time schedules use the explicit IANA timezone (default `America/Chicago`) instead of the Hostless runtime timezone. The temporary Chromium working directory can be recreated after a restart because the browser storage state is restored from Turso. The pinned Chromium runtime is provisioned by `scripts/setup-local-browser.mjs`.

## Owner sign-in from a phone

1. Sign in to Apollo in the phone browser.
2. Open `/bulletin/browser` on the Apollo Node 1 origin.
3. Authenticate with the existing owner-protected browser console.
4. Use the live screenshot, tap controls, and text field to sign in to ChatGPT in the isolated Apollo browser.
5. Open the conversation for the assistant/custom GPT you want the resumer to use (for example, your SPMT helper conversation), then copy that conversation's exact URL into the Bulletin task.
6. Wait for the browser status to show the signed-in ChatGPT page. Browser interactions persist the updated storage state to Turso.

The ChatGPT browser session is separate from the ChatGPT app session on the phone. The console lets the owner operate that dedicated hosted browser from the phone; it does not take control of the ChatGPT Android app or this current conversation.

The worker does not choose or switch custom GPTs, models, or connected apps. It continues only the exact conversation URL supplied with the task, so select the intended helper conversation first.

## Dispatch behavior

- Only exact `https://chatgpt.com/c/<conversation-id>` conversation URLs are accepted; shared links, query strings, fragments, and other origins are rejected.
- The worker uses only the visible signed-in ChatGPT UI. It does not use private endpoints, bypass sign-in, or call an unofficial ChatGPT API.
- Existing unsent composer drafts are never overwritten.
- A visible Send control must become enabled after the worker fills an empty composer. It clicks at most once per cycle.
- It waits for a new assistant response and idle composer state before recording a receipt.
- A timeout or ambiguous send is marked uncertain and is never automatically retried.
- Browser controls remain owner-protected and are routed through the existing Apollo Bulletin proxy.
- The worker does not access or control Lounge's browser.

## Bounced work

Each ChatGPT task receives a unique completion marker and a configurable 1–100 cycle limit (default 8). If the response does not contain the marker on its own line, the next continuation is queued for 60 seconds later. A genuine completion marker ends the task. Each task also has a separate unique owner-review marker; the assistant emits it alone on its own line when it needs owner input and must not navigate the hosted ChatGPT browser away from the exact conversation. The owner can open the task's review capability URL from Bulletin. GET is read-only; an explicit confirmation POST writes the one-shot review signal, so link previews cannot pause a task. The capability URL is not included in ChatGPT prompts; merely echoing a URL in an assistant reply does not request review. An exhausted cycle budget also pauses the task. Uncertain sends are never automatically continued or retried.

## Security and browser trust boundary

The persisted task queue and Playwright storage state include private prompts, activity details, completion/review markers, bearer review URLs, ChatGPT cookies, local storage, and IndexedDB. Both JSON payloads are AES-256-GCM encrypted at rest before they are written to the shared Turso database. The encryption key is derived from the existing Node 1-only `DSH_TURSO_AUTH_TOKEN`; current Node 1 diagnostics show it is configured, while Node 2 diagnostics do not list it. The shared Turso token still allows Node 2 to read ciphertext, but not task prompts, review capabilities, or the browser session. The Node 1 DSH token must remain stable and recoverable while these records are needed. A missing or changed key causes queue/browser startup to fail closed without clearing the persisted rows; permanent loss of the prior key makes those encrypted records unrecoverable. Readiness requires the encryption credential plus encrypted queue and browser-state write/read round trips. This reduces cross-node exposure; it does not protect the session from Node 1 itself, a compromised Node 1 process, or an administrator with access to the Node 1-only credential.

The hosted worker is deliberately separate from Lounge's existing browser. It does not reuse Lounge's authenticated profile. The existing local work-resumer Chrome extension is not a verified adapter for this hosted service. The owner must sign in to the hosted worker separately before real ChatGPT dispatch can be verified. The optional GitHub live-write smoke uses only an existing shared writable `TURSO_AUTH_TOKEN` secret when present; it never falls back to the read-only node-scoped GitHub tokens. The mandatory post-deploy readiness probe runs inside Node 1 with its existing Hostless runtime credential.
