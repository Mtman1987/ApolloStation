// Movie Night per-title spools: two different titles must stream at the
// same time through scripts/hostless/movie-night.mjs (the old single
// global spool aborted the first title when a second one started), two
// viewers of the SAME title must share one upstream pull, the spool cap
// must refuse a further title plainly instead of piling onto the node,
// idle spools must be swept, and one title's provider failure must not
// take down other titles or the server.
//
// The server is spawned as a child process against a local fake Xtream
// provider on loopback; every byte stays on 127.0.0.1.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SIZE = 256 * 1024;
const SLOW = new Set(["1001", "1002", "3001", "3002", "3003"]);
const BROKEN = "999999";
const pulls = new Map();
const fillFor = (id) => Number(id) % 256;
const bodyFor = (id) => Buffer.alloc(SIZE, fillFor(id));

let provider;
let providerBase;

before(async () => {
  provider = createServer((req, res) => {
    const m = /^\/movie\/testuser\/testpass\/(\d+)\.mp4$/.exec(req.url || "");
    if (!m) { res.writeHead(404); return res.end(); }
    const id = m[1];
    pulls.set(id, (pulls.get(id) || 0) + 1);
    if (id === BROKEN) { res.writeHead(500); return res.end("provider boom"); }
    const range = /bytes=(\d+)-/.exec(req.headers.range || "");
    const start = range ? Number(range[1]) : 0;
    const body = bodyFor(id).subarray(start);
    res.writeHead(206, {
      "content-type": "video/mp4",
      "content-range": `bytes ${start}-${SIZE - 1}/${SIZE}`,
      "content-length": String(body.length),
      "accept-ranges": "bytes",
    });
    if (!SLOW.has(id)) return res.end(body);
    // Slow titles drip, so their spool pull stays in flight long enough
    // for a second title to start while the first is still pulling.
    let off = 0;
    const timer = setInterval(() => {
      const part = body.subarray(off, off + 32 * 1024);
      off += part.length;
      if (part.length) res.write(part);
      if (off >= body.length) { clearInterval(timer); res.end(); }
    }, 60);
    res.on("close", () => clearInterval(timer));
  });
  await new Promise((r) => provider.listen(0, "127.0.0.1", r));
  providerBase = `http://127.0.0.1:${provider.address().port}`;
});

after(() => provider?.close());

const freePort = () => new Promise((resolve) => {
  const s = createServer();
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});

async function startMovieNight(extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "movie-night-test-"));
  const spoolDir = join(dir, "spool");
  const port = await freePort();
  const env = { ...process.env };
  delete env.DISCORD_BOT_TOKEN;
  delete env.DEV_STORE_CHANNEL_ID;
  delete env.DEV_STORE_DISCORD_USER_ID;
  Object.assign(env, {
    MOVIE_NIGHT_PORT: String(port),
    MOVIE_NIGHT_STATE_PATH: join(dir, "state.json"),
    MOVIE_NIGHT_SPOOL_DIR: spoolDir,
    HEARMEOUT_XTREAM_BASE_URL: providerBase,
    HEARMEOUT_XTREAM_USERNAME: "testuser",
    HEARMEOUT_XTREAM_PASSWORD: "testpass",
  }, extraEnv);
  const child = spawn(process.execPath, ["scripts/hostless/movie-night.mjs"], { cwd: ROOT, env });
  let bootLog = "";
  child.stdout.on("data", (c) => { bootLog += c; });
  child.stderr.on("data", (c) => { bootLog += c; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      const res = await fetch(base + "/health/movie-night");
      if (res.ok) break;
    } catch {}
    if (Date.now() > deadline) throw new Error("movie-night did not come up: " + bootLog);
    await new Promise((r) => setTimeout(r, 150));
  }
  const login = await fetch(base + "/api/movie-night/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "spool-tester", password: "pw" }),
  });
  assert.equal(login.status, 200, "login should succeed: " + bootLog);
  const setCookies = login.headers.getSetCookie ? login.headers.getSetCookie() : [login.headers.get("set-cookie") || ""];
  const cookie = setCookies.map((c) => c.split(";")[0]).find((c) => c.startsWith("mn_session="));
  assert.ok(cookie, "login should set the session cookie");
  const stop = () => { try { child.kill("SIGKILL"); } catch {} rmSync(dir, { recursive: true, force: true }); };
  return { base, cookie, spoolDir, stop };
}

const streamUrl = (base, id) => `${base}/api/movie-night/stream?kind=movie&id=${id}&ext=mp4`;

async function openStream(base, cookie, id) {
  const controller = new AbortController();
  const res = await fetch(streamUrl(base, id), {
    headers: { cookie, range: "bytes=0-" },
    signal: controller.signal,
  });
  return { res, controller, reader: res.body.getReader() };
}

async function readRest(reader) {
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function readAll(base, cookie, id) {
  const res = await fetch(streamUrl(base, id), { headers: { cookie, range: "bytes=0-" } });
  return { status: res.status, body: Buffer.from(await res.arrayBuffer()), json: null };
}

function assertTitleBody(body, id) {
  assert.equal(body.length, SIZE, `title ${id} should deliver the full body`);
  assert.ok(body.every((b) => b === fillFor(id)), `title ${id} should deliver its own bytes, not another title's`);
}

test("two different titles stream at the same time; the second does not kill the first", { timeout: 30000 }, async () => {
  const mn = await startMovieNight();
  try {
    const a = await openStream(mn.base, mn.cookie, "1001");
    assert.equal(a.res.status, 206);
    const aFirst = Buffer.from((await a.reader.read()).value);
    assert.ok(aFirst.length > 0, "first title should be flowing");

    const b = await openStream(mn.base, mn.cookie, "1002");
    assert.equal(b.res.status, 206);
    const bFirst = Buffer.from((await b.reader.read()).value);
    assert.ok(bFirst.length > 0, "second title should flow while the first is still pulling");

    const files = readdirSync(mn.spoolDir);
    assert.ok(files.includes("apollo-movie-night-spool-movie-1001-mp4.bin"), "first title keeps its own spool file");
    assert.ok(files.includes("apollo-movie-night-spool-movie-1002-mp4.bin"), "second title gets its own spool file");

    assertTitleBody(Buffer.concat([aFirst, await readRest(a.reader)]), "1001");
    assertTitleBody(Buffer.concat([bFirst, await readRest(b.reader)]), "1002");
  } finally { mn.stop(); }
});

test("two viewers of the same title share one upstream pull", { timeout: 30000 }, async () => {
  const mn = await startMovieNight();
  try {
    const [one, two] = await Promise.all([readAll(mn.base, mn.cookie, "2001"), readAll(mn.base, mn.cookie, "2001")]);
    assert.equal(one.status, 206);
    assert.equal(two.status, 206);
    assertTitleBody(one.body, "2001");
    assertTitleBody(two.body, "2001");
    assert.equal(pulls.get("2001"), 1, "the provider should see exactly one pull for the shared title");
  } finally { mn.stop(); }
});

test("the cap refuses a fourth title plainly while three are actively serving, then frees a slot when a viewer leaves", { timeout: 30000 }, async () => {
  const mn = await startMovieNight();
  try {
    const held = [];
    for (const id of ["3001", "3002", "3003"]) {
      const s = await openStream(mn.base, mn.cookie, id);
      assert.equal(s.res.status, 206, `title ${id} should start`);
      const first = await s.reader.read();
      assert.ok(first.value?.length > 0, `title ${id} should be flowing`);
      held.push({ id, ...s, first: Buffer.from(first.value) });
    }
    const refused = await fetch(streamUrl(mn.base, "3004"), { headers: { cookie: mn.cookie, range: "bytes=0-" } });
    assert.equal(refused.status, 503, "a fourth distinct title must be refused while all slots are actively serving");
    const refusedBody = await refused.json();
    assert.match(refusedBody.error || "", /too many titles/);

    held[0].controller.abort();
    await held[0].reader.read().catch(() => {});
    let fourth = null;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const attempt = await readAll(mn.base, mn.cookie, "3004");
      if (attempt.status === 206) { fourth = attempt; break; }
      await new Promise((r) => setTimeout(r, 300));
    }
    assert.ok(fourth, "the fourth title should start once a viewer has left and freed a slot");
    assertTitleBody(fourth.body, "3004");

    const survivor = held[1];
    assertTitleBody(Buffer.concat([survivor.first, await readRest(survivor.reader)]), survivor.id);
    held[2].controller.abort();
  } finally { mn.stop(); }
});

test("an idle spool is swept: its file is removed after the idle window", { timeout: 30000 }, async () => {
  const mn = await startMovieNight({ MOVIE_NIGHT_SPOOL_IDLE_MS: "1500", MOVIE_NIGHT_SPOOL_SWEEP_MS: "300" });
  try {
    const got = await readAll(mn.base, mn.cookie, "4001");
    assert.equal(got.status, 206);
    assertTitleBody(got.body, "4001");
    const file = join(mn.spoolDir, "apollo-movie-night-spool-movie-4001-mp4.bin");
    assert.ok(existsSync(file), "the spool file should exist right after viewing");
    const deadline = Date.now() + 8000;
    while (existsSync(file) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    assert.ok(!existsSync(file), "the idle spool file should be swept away");
  } finally { mn.stop(); }
});

test("one title's provider failure answers 502 for that title and leaves other titles and the server healthy", { timeout: 30000 }, async () => {
  const mn = await startMovieNight();
  try {
    const bad = await fetch(streamUrl(mn.base, BROKEN), { headers: { cookie: mn.cookie, range: "bytes=0-" } });
    assert.equal(bad.status, 502);
    const badBody = await bad.json();
    assert.match(badBody.error || "", /provider stream failed/);

    const good = await readAll(mn.base, mn.cookie, "5001");
    assert.equal(good.status, 206, "another title should still stream after the failure");
    assertTitleBody(good.body, "5001");

    const health = await fetch(mn.base + "/health/movie-night");
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ready, true);
  } finally { mn.stop(); }
});
