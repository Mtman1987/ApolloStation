import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const client = readFileSync(new URL("../apps/spacemountain-web/src/client.ts", import.meta.url), "utf8");
const page = readFileSync(new URL("../apps/spacemountain-web/src/page.ts", import.meta.url), "utf8");
const service = readFileSync(new URL("../apps/spmt-service/src/index.ts", import.meta.url), "utf8");

test("SPMT bridge sign-in loads the Apollo shell instead of the saved-session screen", () => {
  const submit = client.slice(client.indexOf("async function submitLogin"), client.indexOf("async function authRequest"));
  assert.match(submit, /await loadShell\(\);\s*sessionRecovery\.authenticated\(\);\s*refreshOnceSignedIn\(\);/);
  assert.doesNotMatch(submit, /showSavedSession\(\)/);
});

test("restoring a session goes straight to loadShell without the cookie-only shortcut", () => {
  const restore = client.slice(client.indexOf("async function restoreShell"), client.indexOf("async function submitLogin"));
  assert.doesNotMatch(restore, /showSavedSession\(\)/);
  assert.match(restore, /await loadShell\(\);/);
});

test("bridge-login validates an Apollo token in-process, heals tenants, and creates no profile", () => {
  // Slice 21 Part 2 (f00d8335) brought sign-in home to the node addresses:
  // Apollo is the identity authority, so a pasted bridge token is an Apollo
  // token validated in-process against the profile it was issued to. The
  // old donor-bridge road bootstrapped an owner workspace from an external
  // donor identity (resolveDonorWorkspace); that bootstrap is gone from
  // this road and no profile or tenant is created here.
  const start = service.indexOf('url.pathname === "/v1/auth/session/bridge-login"');
  const end = service.indexOf('url.pathname === "/v1/auth/spmt/start"', start);
  assert.ok(start > 0 && end > start, "bridge-login route exists before the SPMT start route");
  const block = service.slice(start, end);
  assert.match(block, /auth\.authenticateAccessToken\(bridgeToken\)/);
  assert.match(block, /principal\.actorType !== "user"/);
  assert.match(block, /error: "spmt_token_rejected"/);
  assert.match(block, /data\.getProfile\(principal\.actorId\)/);
  assert.match(block, /healProfileTenantIds\(profile\)/, "owned tenants are healed onto the session, as the other sign-in roads do");
  assert.match(block, /issueHumanSession\(\{ userId: profile\.userId, scopes: USER_SCOPES, tenantIds \}\)/);
  assert.match(block, /auth\.issueBrowserSession\(issued\.accessToken\)/);
  assert.doesNotMatch(block, /resolveDonorWorkspace|registerTenant|registerUser|registerProfileOnly/, "bridge-login must not bootstrap a workspace");
  // The heal itself: owned active tenants are added and persisted, nothing
  // listed is ever removed.
  const healStart = service.indexOf("const healProfileTenantIds");
  const heal = service.slice(healStart, service.indexOf("const resolveDonorWorkspace", healStart));
  assert.match(heal, /tenant\.status === "active" && tenant\.ownerUserId === profile\.userId/);
  assert.match(heal, /\[\.\.\.new Set\(\[\.\.\.profile\.tenantIds, \.\.\.activeOwnedTenantIds\]\)\]/);
  assert.match(heal, /data\.setUserTenants\(profile\.userId, tenantIds\)/);
});

test("the retired /v1/auth/session/bridge path answers 404", () => {
  assert.match(service, /url\.pathname === "\/v1\/auth\/session\/bridge"\) return json\(response, 404/);
});

test("SPMT sign-in starts and completes through a PKCE public client with no client secret", () => {
  const start = service.indexOf('url.pathname === "/v1/auth/spmt/start"');
  const callback = service.indexOf('url.pathname === "/v1/auth/spmt/callback"');
  assert.ok(start > 0 && callback > start, "start and callback routes exist in order");
  const flow = service.slice(start, service.indexOf('url.pathname === "/v1/auth/linked-provider-recovery/start"', callback));
  // Slice 21 Part 2 (f00d8335): the authorize and exchange roads live on
  // this authority at the node address, not on the retired spmt.live
  // deployment. Start requires an existing Apollo session, sends the
  // browser to this authority's own /v1/oauth/authorize, and the callback
  // exchanges the code in-process; no donor workspace is bootstrapped.
  assert.match(flow, /spmtError", "session_required"/);
  assert.match(flow, /new URL\(`\$\{publicBaseUrl\}\/v1\/oauth\/authorize`\)/);
  assert.match(flow, /authorize\.searchParams\.set\("client_id", SPMT_APOLLO_CLIENT_ID\)/);
  assert.match(flow, /code_challenge_method", "S256"/);
  assert.match(flow, /data\.exchangeCode\(\{ code, clientId: SPMT_APOLLO_CLIENT_ID, redirectUri: `\$\{publicBaseUrl\}\/v1\/auth\/spmt\/callback`, codeVerifier: pending\.verifier \}\)/);
  assert.doesNotMatch(flow, /client_secret/i);
  assert.doesNotMatch(flow, /resolveDonorWorkspace/, "the PKCE road must not bootstrap a donor workspace");
  assert.match(flow, /healProfileTenantIds\(profile\)/);
  assert.match(flow, /issueBrowserSession\(issued\.accessToken\)/);
  assert.match(flow, /timingSafeEqual\(Buffer\.from\(state\)/);
});

test("a rejected or missing session defaults to Apollo provider recovery with SPMT bridge optional", () => {
  const restore = client.slice(client.indexOf("async function restoreShell"), client.indexOf("async function submitLogin"));
  const gate = client.slice(client.indexOf("function showAuth"), client.indexOf("function showSessionUnavailable"));
  assert.match(restore, /No active Apollo session was found in this browser/);
  assert.match(restore, /recover your existing account with its linked Twitch or Discord identity/);
  assert.match(gate, /authView\.dataset\.mode = "signin"/);
  assert.match(gate, /selectTab\("apollo"\)/);
  assert.doesNotMatch(gate, /selectTab\("spmt"\)/);
  assert.match(gate, /reportBrowserDiagnostic\("auth-gate-shown"/);
});


test("SPMT proxy promise rejections are caught by the HTTP handler", () => {
  const server = readFileSync(new URL("../apps/spacemountain-web/src/server.ts", import.meta.url), "utf8");
  assert.match(server, /return await proxy\(response,request,url,spmtOrigin,fetchImpl,false,true\);/);
  assert.match(server, /return await proxy\(response, request, url, spmtOrigin, fetchImpl\);/);
});
test("linked-provider recovery is username-bound, password-setting, and automatically signs into Apollo", () => {
  assert.match(page, /id="apollo-recovery-discord"/);
  assert.match(page, /id="apollo-recovery-twitch"/);
  assert.match(page, /Recover \/ Set Password/);
  assert.match(page, /id="apollo-recovery-password"[^>]*\bhidden\b/);
  assert.ok(page.indexOf('<form id="apollo-recovery-password"') > page.indexOf('</form>', page.indexOf('<form id="apollo-login-form"')), "recovery password entry must be a separate form, not nested");
  assert.match(page, /id="apollo-recovery-password-value" type="password"[^>]*minlength="12"/);
  assert.match(page, /id="apollo-recovery-password-confirm"/);
  assert.match(page, /id="apollo-recovery-submit"/);
  assert.doesNotMatch(page, /id="apollo-recovery-start" hidden/);
  assert.match(client, /startLinkedProviderRecovery\("discord"\)/);
  assert.match(client, /startLinkedProviderRecovery\("twitch"\)/);
  assert.match(client, /new URLSearchParams\(\{ provider, username \}\)/);
  assert.match(client, /sessionStorage\.setItem\("apollo-recovery-username"/);
  assert.match(client, /fetch\("\/v1\/auth\/linked-provider-recovery\/password"/);
  assert.match(client, /await hasSavedSessionCookie\(\)/);

  const start = service.slice(service.indexOf('url.pathname === "/v1/auth/linked-provider-recovery/start"'), service.indexOf('url.pathname === "/v1/auth/linked-provider-recovery/password"'));
  const callbackStart = service.indexOf('url.pathname === "/v1/onboarding/twitch/callback"');
  const callback = service.slice(callbackStart, service.indexOf("const pendingLink = decodeProviderLinkCookie", callbackStart));
  const password = service.slice(service.indexOf('url.pathname === "/v1/auth/linked-provider-recovery/password"'), service.indexOf('url.pathname === "/v1/auth/login"'));
  assert.match(start, /provider !== "discord" && provider !== "twitch"/);
  assert.match(start, /url\.searchParams\.get\("username"\)/);
  assert.match(start, /state, username/);
  assert.match(start, /onboarding\/twitch\/callback/);
  assert.match(callback, /timingSafeEqual\(Buffer\.from\(state\), Buffer\.from\(recovery\.state\)\)/);
  assert.match(callback, /accounts\.createLinkedProviderPasswordReset\(recovery\.username, provider, identity\.id, state\)/);
  assert.doesNotMatch(callback, /issueBrowserSession|resolveDonorWorkspace/);
  assert.match(password, /completeLinkedProviderPasswordReset\(ticket, username, password\)/);
  assert.match(password, /auth\.issueBrowserSession\(result\.tokens\.accessToken\)/);

  const server = readFileSync(new URL("../apps/spacemountain-web/src/server.ts", import.meta.url), "utf8");
  assert.match(server, /linked-provider-recovery\/password"\) return method === "POST"/);
});

test("linked-provider recovery restores provider selection after a failed password reset", () => {
  const start = client.indexOf("async function submitLinkedProviderRecovery");
  const end = client.indexOf("async function submitApolloRegistration", start);
  const flow = client.slice(start, end);
  const failure = flow.slice(flow.indexOf("} catch (error) {"), flow.indexOf("} finally {"));
  assert.match(failure, /recoveryPasswordPanel\.hidden = true/);
  assert.match(failure, /recoveryReady = false/);
  assert.match(failure, /recoveryStart\.hidden = false/);
  assert.match(failure, /recoveryPasswordInput\.value = ""/);
  assert.match(failure, /recoveryPasswordConfirm\.value = ""/);
  assert.match(failure, /sessionStorage\.setItem\("apollo-recovery-username", username\)/);
  assert.match(failure, /searchParams\.delete\("recovery"\)/);
  assert.match(failure, /window\.history\.replaceState/);
});

test("missing local Apollo passwords immediately expose direct provider recovery", () => {
  const login = client.slice(client.indexOf("async function submitApolloLogin"), client.indexOf("async function submitApolloRegistration"));
  const authRequest = client.slice(client.indexOf("async function authRequest"), client.indexOf("async function spmtAuthRequest"));
  assert.doesNotMatch(authRequest, /catch\s*\(\s*error\s*\)/, "the shared auth helper must let login failures reach the recovery handler");
  assert.match(login, /valid local password/);
  assert.match(login, /recoveryStart\.hidden = false/);
  assert.match(login, /recoveryDiscord\.focus/);
  assert.match(login, /This account needs a local password[\s\S]*?"working"/);
  assert.match(page, /Verify with Discord/);
  assert.match(page, /Verify with Twitch/);
  assert.match(page, /data-tab="apollo" aria-selected="true"/);
  assert.match(page, /data-tab="spmt" aria-selected="false"/);
});
