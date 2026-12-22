import assert from "node:assert/strict";
import test from "node:test";
import {
  AGNES_VIDEO_MODEL, AgnesVideoError, agnesBenchState, agnesBillingSignal,
  agnesConfigured, generateAgnesVideo, resetAgnesBench,
} from "../apps/streamweaver/dist/dm-agnes-video.js";

const env = { AGNES_API_KEY: "test-key-not-real" };
const noSleep = async () => {};

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json", ...headers },
  });
}

test("unconfigured and adult mode never call Agnes", async () => {
  resetAgnesBench();
  assert.equal(agnesConfigured({}), false);
  assert.equal(agnesConfigured(env), true);
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw new Error("must not be called"); };
  await assert.rejects(
    generateAgnesVideo("a shark", { env: {}, fetchImpl, sleepImpl: noSleep }),
    (e) => e instanceof AgnesVideoError && e.code === "not-configured");
  await assert.rejects(
    generateAgnesVideo("a shark", { env, adultMode: true, fetchImpl, sleepImpl: noSleep }),
    (e) => e instanceof AgnesVideoError && e.code === "bad-request");
  assert.equal(calls, 0);
});

test("happy path: Flash only, 720P, 5s cap, poll then download", async () => {
  resetAgnesBench();
  const seen = [];
  const clip = Buffer.alloc(2048, 7);
  const fetchImpl = async (url, init) => {
    seen.push(String(url));
    if (String(url).endsWith("/v1/videos")) {
      const body = JSON.parse(init.body);
      assert.equal(body.model, AGNES_VIDEO_MODEL);
      assert.equal(body.mode, "text");
      assert.equal(body.size, "720P");
      assert.equal(body.seconds, "5");
      assert.equal(body.n, 1);
      assert.equal(init.headers.authorization, "Bearer test-key-not-real");
      return jsonResponse({ video_id: "vid-1", status: "queued" });
    }
    if (String(url).includes("/agnesapi?")) {
      assert.match(String(url), /model_name=agnes-video-2\.5-flash/);
      return jsonResponse({ status: "completed", url: "https://cdn.example/clip.mp4" });
    }
    return new Response(clip, { status: 200 });
  };
  const out = await generateAgnesVideo("a red heeler catching a frisbee",
    { env, fetchImpl, sleepImpl: noSleep, seconds: 12 });
  assert.equal(out.bytes.length, 2048);
  assert.equal(out.contentType, "video/mp4");
  assert.match(out.provider, /agnes-video-2\.5-flash/);
  assert.equal(seen.length, 3);
});

test("402 and non-$0 charge bench the lane (never silently bill)", async () => {
  resetAgnesBench();
  assert.equal(agnesBillingSignal({ cost: 0 }), false);
  assert.equal(agnesBillingSignal({ billing: { charge: 0.125 } }), true);
  assert.equal(agnesBillingSignal({ status: "completed" }), false);
  const fetch402 = async () => jsonResponse({ error: "payment" }, 402);
  await assert.rejects(
    generateAgnesVideo("a shark", { env, fetchImpl: fetch402, sleepImpl: noSleep }),
    (e) => e instanceof AgnesVideoError && e.code === "billing");
  assert.equal(agnesBenchState().benched, true);
  assert.equal(agnesBenchState().reason, "billing");
  // Benched: next call refuses before any network.
  let calls = 0;
  await assert.rejects(
    generateAgnesVideo("a shark", {
      env, sleepImpl: noSleep,
      fetchImpl: async () => { calls += 1; throw new Error("must not be called"); },
    }),
    (e) => e instanceof AgnesVideoError && e.code === "benched");
  assert.equal(calls, 0);
  resetAgnesBench();
});

test("429 benches by Retry-After, caller falls back to GIF", async () => {
  resetAgnesBench();
  const fetch429 = async () => jsonResponse({ error: "slow down" }, 429, { "retry-after": "900" });
  await assert.rejects(
    generateAgnesVideo("a shark", { env, fetchImpl: fetch429, sleepImpl: noSleep }),
    (e) => e instanceof AgnesVideoError && e.code === "quota" && e.benchMs === 900_000);
  resetAgnesBench();
});
