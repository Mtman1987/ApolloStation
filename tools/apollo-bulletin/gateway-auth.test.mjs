import test from "node:test";
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const builtGatewayUrl = new URL("../../apps/spacemountain-web/dist/integrated-server.js", import.meta.url);
let authorizeBulletinRequest;
try {
  await access(fileURLToPath(builtGatewayUrl));
  ({ authorizeBulletinRequest } = await import(builtGatewayUrl.href));
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}
const options = { skip: typeof authorizeBulletinRequest !== "function" };

test("Bulletin gateway permits only the public health/review exceptions and authenticates cron separately", options, async () => {
  const origin = "http://127.0.0.1:3000";
  let calls = 0;
  const neverFetch = async () => { calls++; throw new Error("unexpected identity lookup"); };
  const health = await authorizeBulletinRequest({ headers:{}, method:"GET" }, "/bulletin/health/ready", origin, neverFetch, {});
  assert.equal(health.authorized, true);
  assert.equal(health.reason, "public-readiness");
  const review = await authorizeBulletinRequest({ headers:{}, method:"GET" }, "/bulletin/review/123e4567-e89b-42d3-a456-426614174000", origin, neverFetch, {});
  assert.equal(review.authorized, true);
  assert.equal(review.reason, "review-capability-link");
  const reviewPost = await authorizeBulletinRequest({ headers:{}, method:"POST" }, "/bulletin/review/123e4567-e89b-42d3-a456-426614174000", origin, neverFetch, {});
  assert.equal(reviewPost.authorized, true);
  assert.equal(reviewPost.reason, "review-capability-link");
  const noCronToken = await authorizeBulletinRequest({ headers:{}, method:"POST" }, "/bulletin/api/cron/tick", origin, neverFetch, {});
  assert.equal(noCronToken.status, 503);
  const wrongCronToken = await authorizeBulletinRequest({ headers:{ authorization:"Bearer wrong" }, method:"POST" }, "/bulletin/api/cron/tick", origin, neverFetch, { APOLLO_BULLETIN_CRON_TOKEN:"primary" });
  assert.equal(wrongCronToken.status, 401);
  const cronToken = await authorizeBulletinRequest({ headers:{ authorization:"Bearer primary" }, method:"POST" }, "/bulletin/api/cron/tick", origin, neverFetch, { APOLLO_BULLETIN_CRON_TOKEN:"primary", APOLLO_BROWSER_CONTROL_PASSWORD:"fallback" });
  assert.equal(cronToken.authorized, true);
  const fallbackToken = await authorizeBulletinRequest({ headers:{ authorization:"Bearer fallback" }, method:"POST" }, "/bulletin/api/cron/tick", origin, neverFetch, { APOLLO_BROWSER_CONTROL_PASSWORD:"fallback" });
  assert.equal(fallbackToken.authorized, true);
  assert.equal(calls, 0);
});

test("ordinary Bulletin APIs require a verified platform-owner SPMT session", options, async () => {
  const origin = "http://127.0.0.1:3000";
  let forwarded;
  const ownerFetch = async (url, init) => {
    forwarded = { url:String(url), cookie:init.headers.cookie };
    return new Response(JSON.stringify({ authenticated:true, platformOwner:true, actorId:"usr-owner" }), { status:200, headers:{"content-type":"application/json"} });
  };
  let calls = 0;
  const noCookie = await authorizeBulletinRequest({ headers:{}, method:"GET" }, "/bulletin/api/tasks", origin, async (...args) => { calls++; return ownerFetch(...args); }, {});
  assert.equal(noCookie.status, 401);
  assert.equal(calls, 0);
  const owner = await authorizeBulletinRequest({ headers:{ cookie:"spmt_session=owner" }, method:"GET" }, "/bulletin/api/tasks", origin, ownerFetch, {});
  assert.equal(owner.authorized, true);
  assert.equal(owner.reason, "apollo-owner-session");
  assert.equal(forwarded.url, origin + "/v1/auth/session/check");
  assert.equal(forwarded.cookie, "spmt_session=owner");

  const nonOwner = await authorizeBulletinRequest({ headers:{ cookie:"spmt_session=user" }, method:"GET" }, "/bulletin/api/tasks", origin,
    async () => new Response(JSON.stringify({ authenticated:true, platformOwner:false, actorId:"usr-user" }), { status:200 }), {});
  assert.equal(nonOwner.status, 403);

  const wrongPinnedActor = await authorizeBulletinRequest({ headers:{ cookie:"spmt_session=other" }, method:"GET" }, "/bulletin/api/tasks", origin,
    async () => new Response(JSON.stringify({ authenticated:true, platformOwner:true, actorId:"usr-other" }), { status:200 }),
    { APOLLO_BULLETIN_OWNER_ACTOR_ID:"usr-owner" });
  assert.equal(wrongPinnedActor.status, 403);

  const identityUnavailable = await authorizeBulletinRequest({ headers:{ cookie:"spmt_session=owner" }, method:"GET" }, "/bulletin/api/tasks", origin,
    async () => new Response("unavailable", { status:500 }), {});
  assert.equal(identityUnavailable.status, 503);
});
