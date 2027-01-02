export const DEVELOPER_MANIFEST_EXAMPLE = Object.freeze({
  appId: "my-community-app",
  name: "My Community App",
  description: "A developer-owned app registered through the SPMT catalog.",
  version: "1.0.0",
  launchUrl: "https://app.example.com/spmt",
  iconUrl: "https://app.example.com/icon.png",
  allowedScopes: ["identity:read", "xp:read"],
  surfaces: ["shell", "standalone"],
  status: "active",
});

export function renderDeveloperDocsPage(buildSha: string) {
  const manifest = JSON.stringify(DEVELOPER_MANIFEST_EXAMPLE, null, 2);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="dark">
  <meta name="robots" content="noindex,nofollow,noarchive">
  <title>SPMT Developer App Quickstart</title>
  <link rel="stylesheet" href="/assets/web/developer-docs.css">
</head>
<body>
  <header class="docs-header">
    <a href="/">← ApolloStation</a>
    <span>SPMT DEVELOPER DOCS</span>
    <small>Build ${escapeHtml(buildSha)}</small>
  </header>
  <main>
    <section class="hero">
      <span>APP CATALOG · V1</span>
      <h1>Bring an app into the ecosystem without a hardcoded tile.</h1>
      <p>A developer supplies the identity, launch URL, surfaces, and requested scopes. ApolloStation validates that manifest and the public SPMT SDK registers it. Submission creates a pending-review record with automated validation findings; a reviewer publishes or rejects it, and only publishing creates or updates the catalog record. Tenant installation and permission grants remain a separate human decision.</p>
      <div class="actions"><a class="primary" href="/#developer-console">Open Add Developer App</a><a href="/docs/examples/app-manifest.json">View example manifest</a></div>
    </section>

    <nav class="toc" aria-label="Developer documentation">
      <a href="/docs">Ecosystem user guide</a><a href="/docs/developers/streamweaver">StreamWeaver integration</a><a href="/docs/streamweaver/parity">Parity status</a><a href="#quickstart">UI quickstart</a><a href="#manifest">Manifest</a><a href="#sdk">SDK</a><a href="#workspace">Workspace</a><a href="#commlink">Commlink + IRC</a><a href="#ai">Stellar + Coder</a><a href="#lifecycle">Lifecycle</a><a href="#troubleshooting">Troubleshooting</a>
    </nav>

    <section id="quickstart">
      <span>QUICKSTART</span><h2>Register through the human-facing UI</h2>
      <ol>
        <li>Sign into ApolloStation with a developer or catalog-publisher account.</li>
        <li>Select <strong>Add developer app</strong>.</li>
        <li>Enter the fields manually, paste manifest JSON, or import an HTTPS manifest URL.</li>
        <li>Review the exact manifest preview and acknowledge the requested scopes.</li>
        <li>Select <strong>Register app through SDK</strong>. The UI calls <code>SpmtClient.registerApp()</code>; it does not inject a card locally.</li>
        <li>After a reviewer publishes the submission, refresh Shipyard and install the app for a tenant. Installation is where the tenant approves scopes.</li>
      </ol>
      <aside>Green sandbox tip: use <strong>Load Nebula Arcade example</strong> to load the Games Hub manifest into the generic form. Nebula Arcade tag game remains one of its twenty equal game modules. Nothing is registered until you review the form and submit it.</aside>
    </section>

    <section id="manifest">
      <span>MANIFEST</span><h2>Host or paste one JSON document</h2>
      <p>Host the document at an HTTPS URL such as <code>https://app.example.com/.well-known/spmt-app.json</code>, or paste the same JSON into the Developer Console.</p>
      <pre><code>${escapeHtml(manifest)}</code></pre>
      <h3>Field reference</h3>
      <div class="table-wrap"><table><thead><tr><th>Field</th><th>Purpose</th><th>Rules</th></tr></thead><tbody>
        <tr><td><code>appId</code></td><td>Stable catalog identity</td><td>Never change it for later versions.</td></tr>
        <tr><td><code>name</code></td><td>Human-facing app name</td><td>Shown in Shipyard.</td></tr>
        <tr><td><code>description</code></td><td>Short capability summary</td><td>No secrets or credentials.</td></tr>
        <tr><td><code>version</code></td><td>Developer release version</td><td>Update when behavior changes.</td></tr>
        <tr><td><code>launchUrl</code></td><td>App entry point</td><td>HTTPS outside localhost.</td></tr>
        <tr><td><code>iconUrl</code></td><td>Optional catalog art</td><td>HTTPS; omit instead of using an empty value.</td></tr>
        <tr><td><code>allowedScopes</code></td><td>Maximum permissions the app may request</td><td>Installation may grant fewer, never more.</td></tr>
        <tr><td><code>surfaces</code></td><td>Supported presentation modes</td><td><code>shell</code>, <code>standalone</code>, <code>overlay</code>, or <code>popout</code>.</td></tr>
        <tr><td><code>status</code></td><td>Catalog visibility</td><td><code>active</code> is visible; <code>disabled</code> is retained but hidden.</td></tr>
      </tbody></table></div>
    </section>

    <section id="sdk">
      <span>SDK QUICKSTART</span><h2>The UI and code use the same operation</h2>
      <pre><code>import { SpmtClient } from "@spmt/sdk";

const spmt = new SpmtClient({
  baseUrl: "https://spmt.example.com",
  appId: "developer-console",
  getAccessToken: () =&gt; developerSessionToken,
});

const manifest = ${escapeHtml(manifest)};
await spmt.registerApp(manifest);</code></pre>
      <p>The authenticated caller needs <code>apps:register</code>. Browser sessions use an HttpOnly cookie; do not put user tokens, provider secrets, OAuth client secrets, or webhook secrets in a manifest.</p>
      <h3>Equivalent registration surfaces</h3>
      <pre><code># CLI
spmt apps register '{"appId":"my-app","name":"My App","description":"My registered app","version":"1.0.0","launchUrl":"https://my-app.example/","allowedScopes":["workspace:read"],"surfaces":["standalone"],"status":"active"}'

# HTTP API
POST /v1/apps
Authorization: Bearer &lt;publisher-session&gt;
Content-Type: application/json

# MCP
spmt.apps.register { ...manifest }</code></pre>
      <p>All four paths call the same <code>apps.register</code> operation, which submits the manifest for manual review instead of publishing it directly. <code>apps.submissions</code> lists the queue, <code>apps.review</code> publishes or rejects a submission, and <code>apps.suspend</code> immediately removes a published app from the catalog listing and blocks new installs. Installation adds a published app to an authorized tenant. SpaceMountain then discovers the installed app for its header dropdown and scrollable sidebar without a source edit or redeployment.</p>
      <h3>Signed developer webhooks</h3>
      <p>Create, list, and disable webhooks through <code>createWebhook()</code>, <code>listWebhooks()</code>, and <code>disableWebhook()</code> on the SDK, the <code>webhooks</code> CLI group, <code>/v1/webhooks</code>, or the <code>spmt.webhooks.*</code> MCP tools, under <code>webhooks:read</code> and <code>webhooks:write</code>. Creation returns the signing value once; store it server-side. Deliveries are at-least-once and signed over the exact raw body, so verify before parsing and deduplicate on the verified event id:</p>
      <pre><code>import { verifySpmtWebhook } from "@spmt/sdk/webhooks";

const verified = verifySpmtWebhook({
  signingSecret: process.env.MY_WEBHOOK_SIGNING_VALUE,
  headers: request.headers,
  rawBody,
});
// verified.event: { id, type, tenantId, payload }</code></pre>
    </section>

    <section id="workspace">
      <span>CANONICAL WORKSPACE</span><h2>Use one workspace, not an app-owned copy</h2>
      <p>Read and update <code>/v1/workspace/profile</code> through <code>SpmtClient.getWorkspaceProfile()</code> and <code>updateWorkspaceProfile()</code>. The profile carries the three dock slots, shared appearance and motion controls, and the active overlay scene. Apps should mount the canonical workspace tray in their live header and retain iframe nodes while their own routes change.</p>
      <h3>Simulation Rooms in workspace embeds</h3>
      <p>Open Simulation Rooms from Workspace, then open a conversation or pin it to Slot 1, 2, or 3. Each slot can hold an app or a room. The room stays mounted while the active app changes. Preview inputs and outputs share one room entry.</p>
      <p>Use <code>listSimulationRooms()</code>, <code>listSimulationRoomEvents()</code>, <code>publishSimulationRoomEvent()</code>, and <code>deleteSimulationRoom()</code> on the SDK. The same operations are available under <code>/v1/simulation-rooms</code> and the <code>spmt.simulation-rooms.*</code> MCP tools. Deleting requires tenant workspace write access and removes the active conversation; canonical audit history is retained.</p>
      <h3>Browser-source outputs</h3>
      <pre><code>const widgets = await spmt.listOverlayWidgets(tenantId);
const issued = await spmt.issueOverlayOutput(
  tenantId,
  widgets[0].manifest.appId,
  widgets[0].manifest.widgetId,
);
// Copy issued.browserSourceUrl now. Its secret token is shown once.
await spmt.revokeOverlayOutput(tenantId, issued.grant.grantId);</code></pre>
      <aside>Only the signed-in ecosystem owner can issue, list, or revoke browser-source grants. An app may register its own widgets, but it cannot mint owner output URLs.</aside>
    </section>

    <section id="commlink">
      <span>COMMLINK + IRC</span><h2>Desks, chat spaces, mail, and events share one authority</h2>
      <p>Use Commlink conversations for desks and chat spaces, notifications for addressed account updates, and platform events for app activity. Creator-tool live chat enters through the provider-neutral Chat Gateway. The developer transport is IRC-compatible and preserves the source app/provider in message tags.</p>
      <pre><code>wss://spacemountain.live/irc
CAP REQ :spmt.tags spmt.events
JOIN #tenant/&lt;tenant-id&gt;</code></pre>
      <p>The isolated Review Sprite intentionally has Discord, Twitch, and Kick credentials disconnected. Test against canonical messages and events there; connect providers only in an authorized deployment environment.</p>
    </section>

    <section id="ai">
      <span>STELLAR CORE + CODER</span><h2>Two workers, two deliberately separate contracts</h2>
      <div class="steps">
        <article><strong>Stella</strong><p>The default ecosystem assistant. A Stellar Core inference worker accepts scoped requests and may retrieve canonical SPMT context.</p></article>
        <article><strong>RAG context</strong><p>Workspace, app, Commlink, and capability context is permission-filtered before it reaches the model worker.</p></article>
        <article><strong>Coder</strong><p>Creates bounded Rotator jobs for a selected app, optionally attaching redacted operational evidence.</p></article>
        <article><strong>Owner controls</strong><p>Model/platform and Coder operations are visible only when the session carries explicit owner scopes.</p></article>
      </div>
      <p>An unavailable descriptor is not a fake response: it means the separate model or Rotator worker has not been connected to that deployment. The SpaceMountain UI remains useful and states that condition directly.</p>
    </section>

    <section id="lifecycle">
      <span>LIFECYCLE</span><h2>Registration is not installation</h2>
      <div class="steps">
        <article><strong>1 · Submit</strong><p>Developer submits the catalog identity and maximum scope request for review; nothing is published yet.</p></article>
        <article><strong>2 · Review</strong><p>SPMT validates URLs, surfaces, and scopes, flags write-like and wildcard scopes, and a reviewer publishes or rejects the exact submitted manifest.</p></article>
        <article><strong>3 · Install</strong><p>A tenant explicitly grants allowed scopes and enables the app.</p></article>
        <article><strong>4 · Launch</strong><p>SpaceMountain opens only a registered, installed, enabled surface.</p></article>
      </div>
      <p>Submitting the same <code>appId</code> updates the existing catalog record while preserving its original creation time. Use that path for new versions; do not create a new identity for every release.</p>
    </section>

    <section id="troubleshooting">
      <span>TROUBLESHOOTING</span><h2>Common registration failures</h2>
      <div class="trouble">
        <details open><summary>“Only an authorized catalog publisher may register an app”</summary><p>Sign in with an account carrying <code>apps:register</code>. Ordinary tenant members can browse and install approved apps but cannot publish catalog records.</p></details>
        <details><summary>The manifest URL cannot be imported</summary><p>Use HTTPS, remove embedded credentials, return JSON directly without a redirect, and keep the response small. The Green Sprite additionally permits only hosts allowed by its deny-by-default network policy. Paste JSON or use the form when a development host is not allowlisted.</p></details>
        <details><summary>“launchUrl must use HTTPS”</summary><p>Production apps must use HTTPS. Plain HTTP is accepted only for localhost development inside an isolated environment.</p></details>
        <details><summary>The app registered but does not appear</summary><p>Confirm the submission was published, not merely submitted, refresh Shipyard, and verify the current session can read the catalog. Pending, rejected, and suspended records remain stored but are intentionally hidden.</p></details>
        <details><summary>The app appears but cannot launch</summary><p>Registration alone is not enough. Install it for the current tenant, approve a subset of <code>allowedScopes</code>, and confirm its chosen surface is listed in <code>surfaces</code>.</p></details>
        <details><summary>A scope is rejected</summary><p>Use letters, numbers, dots, asterisks, colons, underscores, or hyphens. Remove duplicates. Installation cannot grant a scope absent from <code>allowedScopes</code>.</p></details>
        <details><summary>Where did provider output go in Green?</summary><p>Green may accept explicitly enabled live Twitch, Discord, and Kick ingress with <code>SPMT_LIVE_INGRESS_MODE=enabled</code>, but outbound mode remains disabled. Twitch/Discord/Kick replies, DSH delivery, HearMeOut command effects, Overlay Bay previews, and Nebula game results appear in tenant-scoped Simulation Rooms from the shared workspace footer instead of reaching real provider channels.</p></details>
      </div>
    </section>
  </main>
</body>
</html>`;
}

export const DEVELOPER_DOCS_CSS = `
:root{font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#edf5ff;background:#050815;--panel:#0b1228;--line:#8da8dd38;--cyan:#7ee7ff;--green:#72f1b8}*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;background:radial-gradient(circle at 15% -5%,#213b74 0,transparent 35%),radial-gradient(circle at 100% 28%,#351d68 0,transparent 34%),#050815;line-height:1.6}.docs-header{position:sticky;z-index:5;top:0;display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px max(18px,calc((100vw - 1050px)/2));background:#0b1228ee;border-bottom:1px solid var(--line);backdrop-filter:blur(16px)}.docs-header a,.actions a,.toc a{color:#d8e7ff;text-decoration:none}.docs-header span,section>span{font-size:11px;letter-spacing:.18em;font-weight:900;color:var(--cyan)}.docs-header small{color:#7f91b3}main{width:min(1050px,calc(100% - 32px));margin:auto;padding:64px 0 100px}.hero{padding:clamp(24px,5vw,56px);border:1px solid var(--line);border-radius:28px;background:linear-gradient(145deg,#0d1731e8,#080d1dde);box-shadow:0 35px 100px #0008}.hero h1{font-size:clamp(38px,7vw,76px);line-height:1;margin:18px 0 24px;max-width:900px}.hero p,section>p{color:#b8c6df;max-width:850px}.actions{display:flex;gap:12px;flex-wrap:wrap;margin-top:26px}.actions a{border:1px solid var(--line);border-radius:12px;padding:11px 15px;font-weight:800;background:#ffffff08}.actions .primary{color:#06101a;background:linear-gradient(135deg,var(--green),var(--cyan));border:0}.toc{display:flex;gap:10px;flex-wrap:wrap;margin:22px 0 50px}.toc a{padding:8px 12px;border:1px solid var(--line);border-radius:999px;background:#0b1228aa;font-size:13px}section:not(.hero){scroll-margin-top:90px;margin-top:58px}h2{font-size:clamp(28px,4vw,44px);line-height:1.1;margin:8px 0 20px}h3{margin-top:30px}li{margin:9px 0;color:#ccd8ec}aside{margin-top:22px;padding:16px 18px;border:1px solid #72f1b855;border-radius:14px;background:#72f1b80d;color:#c9fbe3}code{font-family:"SFMono-Regular",Consolas,monospace;color:#a9eeff}pre{overflow:auto;padding:20px;border:1px solid var(--line);border-radius:18px;background:#030712;color:#dce8ff;line-height:1.5}.table-wrap{overflow:auto;border:1px solid var(--line);border-radius:18px}table{width:100%;border-collapse:collapse;background:#081022}th,td{padding:13px 15px;text-align:left;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--cyan);font-size:11px;letter-spacing:.1em;text-transform:uppercase}.steps{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}.steps article{padding:18px;border:1px solid var(--line);border-radius:18px;background:var(--panel)}.steps p{font-size:13px;color:#aebbd3}.trouble{display:grid;gap:10px}.trouble details{border:1px solid var(--line);border-radius:15px;background:var(--panel);padding:14px 17px}.trouble summary{cursor:pointer;font-weight:800}.trouble p{color:#b8c6df;margin-bottom:4px}@media(max-width:760px){.docs-header span{display:none}main{padding-top:34px}.steps{grid-template-columns:1fr 1fr}}@media(max-width:480px){.steps{grid-template-columns:1fr}.hero h1{font-size:39px}}
`;

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
}
