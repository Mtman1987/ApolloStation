import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { isOwnerAdminConfirm, normalizeConfirmUsername, triggerUsernameHash } from "../apps/streamweaver/dist/private-dm-controls.js";
import { handleHearMeOutActivityRequest } from "../apps/hearmeout/dist/index.js";

test("cog confirm accepts MT identities, not only the display ownerName", () => {
  assert.equal(isOwnerAdminConfirm("spacemountainlive", undefined), true);
  assert.equal(isOwnerAdminConfirm("@Mtman1987", undefined), true);
  assert.equal(isOwnerAdminConfirm("mtman#1234", undefined), true);
  assert.equal(isOwnerAdminConfirm(" mtman ", { ownerName: "spacemountainlive" }), true);
  assert.equal(isOwnerAdminConfirm("adminperson", { adminUsernames: ["AdminPerson"] }), true);
  assert.equal(isOwnerAdminConfirm("someoneelse", undefined), false);
  assert.equal(isOwnerAdminConfirm("", undefined), false);
  assert.equal(normalizeConfirmUsername("@Foo Bar#0001"), "foobar");
  // Trigger user still passes by hash even when not owner/admin.
  assert.equal(isOwnerAdminConfirm("triggeruser", undefined, triggerUsernameHash("triggeruser")), true);
});

test("Discord Activity page allows Discord framing (no ERR_BLOCKED_BY_RESPONSE headers)", () => {
  let status; let headers; let body = "";
  const response = { writeHead(s, h) { status = s; headers = h; }, end(b) { body = String(b ?? ""); } };
  const handled = handleHearMeOutActivityRequest(
    { method: "GET", headers: {} }, response,
    new URL("http://hearmeout.local/activity?frame_id=test"), {}, undefined, { configured: false });
  assert.equal(handled, true);
  assert.equal(status, 200);
  assert.match(body, /HearMeOut/);
  assert.equal(headers["x-frame-options"], undefined);
  assert.equal(headers["cross-origin-opener-policy"], undefined);
  assert.equal(headers["cross-origin-resource-policy"], "cross-origin");
  assert.match(headers["content-security-policy"], /frame-ancestors https:\/\/discord\.com/);
  assert.match(headers["content-security-policy"], /discordsays\.com/);
});

test("voice worker exposes direct VC speech and gateway routes VC text to it", async () => {
  const worker = await readFile(new URL("../services/hearmeout-voice/server.mjs", import.meta.url), "utf8");
  assert.match(worker, /"\/vc-speak"/);
  assert.match(worker, /joinVoiceChannel/);
  assert.match(worker, /StreamType\.OggOpus/);
  const gateway = await readFile(new URL("../apps/chat-gateway/src/discord-dm-adult-mode.ts", import.meta.url), "utf8");
  assert.match(gateway, /trySpeakInVoiceChannel/);
  assert.match(gateway, /type !== 2 && type !== 13/);
});
