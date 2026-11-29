import test from "node:test";
import assert from "node:assert/strict";
import { ApolloChatGptBrowserWorker, chatGptResponseSettled, isChatGptLoginRequired } from "./browser-worker.mjs";

function fakeWorker({ url = "https://chatgpt.com/", pageClosed = false, browserConnected = true, loginButtonVisible = false, loginLinkVisible = false } = {}) {
  const worker = new ApolloChatGptBrowserWorker({});
  worker.context = { browser: () => browserConnected ? ({ isConnected: () => true }) : null };
  worker.page = {
    isClosed: () => pageClosed,
    url: () => url,
    title: async () => "ChatGPT",
    getByRole: role => ({ first: () => ({ isVisible: async () => role === "button" ? loginButtonVisible : loginLinkVisible }) }),
  };
  return worker;
}

test("browser health requires a live page on an approved OpenAI origin", async () => {
  assert.equal(await fakeWorker().isHealthy(), true);
  assert.equal(await fakeWorker({ url: "https://auth.openai.com/log-in" }).isHealthy(), true);
  assert.equal(await fakeWorker({ url: "about:blank" }).isHealthy(), false);
  assert.equal(await fakeWorker({ url: "https://example.com/" }).isHealthy(), false);
});

test("browser health fails when the page or Chromium process has closed", async () => {
  assert.equal(await fakeWorker({ pageClosed: true }).isHealthy(), false);
  assert.equal(await fakeWorker({ browserConnected: false }).isHealthy(), false);
});

test("a missing page blocks before send and always releases the browser busy lock", async () => {
  const worker = new ApolloChatGptBrowserWorker({});
  const result = await worker.sendTask({ prompt: "Do not send", conversationUrl: "https://chatgpt.com/c/pre-send-recovery" });
  assert.equal(result.submitted, false);
  assert.match(result.reason, /^browser-dispatch-blocked: Dedicated ChatGPT browser is not started/);
  assert.equal(worker.busy, false);
});

test("browser status exposes health separately from ChatGPT login state", async () => {
  for (const url of ["https://chatgpt.com/auth/login", "https://chatgpt.com/auth/signin", "https://chatgpt.com/login", "https://auth.openai.com/log-in", "https://auth.openai.com/sign-in", "https://auth.openai.com/u/login/identifier", "https://auth.openai.com/u/login/password", "https://auth.openai.com/u/signup/identifier"]) {
    const status = await fakeWorker({ url }).status();
    assert.equal(status.healthy, true);
    assert.equal(status.connected, true);
    assert.equal(status.loginRequired, true, url);
  }
});

test("browser status recognizes a sign-in link on the ChatGPT landing page", async () => {
  const status = await fakeWorker({ url:"https://chatgpt.com/", loginLinkVisible:true }).status();
  assert.equal(status.healthy, true);
  assert.equal(status.loginRequired, true);
});

test("browser health fails closed when the context has no connected browser", async () => {
  assert.equal(await fakeWorker({ browserConnected: false }).isHealthy(), false);
});
test("browser status remains inspectable after the page closes", async () => {
  const worker = fakeWorker({ pageClosed: true });
  const status = await worker.status();
  assert.equal(status.healthy, false);
  assert.equal(status.connected, false);
});

test("browser startup records that the session state was persisted to Turso", async () => {
  const previous = process.env.HMO_TEST_BROWSER_PATH;
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "apollo-bulletin-browser-session-"));
  process.env.HMO_TEST_BROWSER_PATH = process.execPath;
  let saved = 0;
  let currentUrl = "about:blank";
  const page = {
    isClosed: () => false,
    url: () => currentUrl,
    title: async () => "ChatGPT",
    goto: async url => { currentUrl = url; },
    getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
  };
  const context = {
    pages: () => [page],
    browser: () => ({ isConnected: () => true }),
    storageState: async options => { assert.equal(options.indexedDB, true); return { cookies: [], origins: [] }; },
    close: async () => {},
  };
  const worker = new ApolloChatGptBrowserWorker({
    profilePath: join(directory, "profile"),
    launch: async () => context,
    sessionStore: { async loadBrowserState() { return null; }, async saveBrowserState() { saved += 1; } },
  });
  try {
    await worker.start();
    assert.equal((await worker.status()).sessionPersistenceReady, false);
    await worker.openLogin();
    const status = await worker.status();
    assert.equal(saved, 1);
    assert.equal(status.sessionPersistenceReady, true);
    assert.ok(Number.isFinite(status.lastSessionPersistedAt));
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
    if (previous === undefined) delete process.env.HMO_TEST_BROWSER_PATH; else process.env.HMO_TEST_BROWSER_PATH = previous;
  }
});

test("browser session persistence failure is visible and not reported ready", async () => {
  const previous = process.env.HMO_TEST_BROWSER_PATH;
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "apollo-bulletin-browser-session-failure-"));
  process.env.HMO_TEST_BROWSER_PATH = process.execPath;
  let currentUrl = "about:blank";
  const page = {
    isClosed: () => false,
    url: () => currentUrl,
    title: async () => "ChatGPT",
    goto: async url => { currentUrl = url; },
    getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
  };
  const context = { pages: () => [page], browser: () => ({ isConnected: () => true }), storageState: async () => ({ cookies: [], origins: [] }), close: async () => {} };
  const worker = new ApolloChatGptBrowserWorker({
    profilePath: join(directory, "profile"),
    launch: async () => context,
    sessionStore: { async loadBrowserState() { return null; }, async saveBrowserState() { throw new Error("simulated Turso write failure"); } },
  });
  try {
    await worker.start();
    await assert.rejects(worker.openLogin(), /simulated Turso write failure/);
    const status = await worker.status();
    assert.equal(status.healthy, true);
    assert.equal(status.sessionPersistenceReady, false);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
    if (previous === undefined) delete process.env.HMO_TEST_BROWSER_PATH; else process.env.HMO_TEST_BROWSER_PATH = previous;
  }
});
test("browser startup restores the stored ChatGPT session state from Turso", async () => {
  const previous = process.env.HMO_TEST_BROWSER_PATH;
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "apollo-bulletin-browser-session-restore-"));
  process.env.HMO_TEST_BROWSER_PATH = process.execPath;
  const storedState = { cookies: [{ name: "test-session-cookie", value: "test-only", domain: "chatgpt.com", path: "/" }], origins: [] };
  let launchOptions;
  const page = { isClosed: () => false, url: () => "https://chatgpt.com/", title: async () => "ChatGPT", getByRole: () => ({ first: () => ({ isVisible: async () => false }) }) };
  const context = { pages: () => [page], browser: () => ({ isConnected: () => true }), close: async () => {} };
  const worker = new ApolloChatGptBrowserWorker({
    profilePath: join(directory, "profile"),
    launch: async (_path, options) => { launchOptions = options; return context; },
    sessionStore: { async loadBrowserState() { return storedState; }, async saveBrowserState() {} },
  });
  try {
    await worker.start();
    assert.deepEqual(launchOptions.storageState, storedState);
    assert.equal((await worker.status()).healthy, true);
  } finally {
    await worker.close();
    await rm(directory, { recursive: true, force: true });
    if (previous === undefined) delete process.env.HMO_TEST_BROWSER_PATH; else process.env.HMO_TEST_BROWSER_PATH = previous;
  }
});

test("completion marker is detected before a long assistant reply is truncated for storage", async () => {
  const marker = "APOLLO_BULLETIN_COMPLETE_LONG_REPLY";
  const reviewMarker = "APOLLO_BULLETIN_REVIEW_LONG_REPLY";
  const fullReply = "Progress detail. ".repeat(900) + "\n" + reviewMarker + "\n" + marker;
  const targetUrl = "https://chatgpt.com/c/long-reply-marker";
  const response = { async waitFor() {}, async innerText() { return fullReply; } };
  const composer = {
    async waitFor() {},
    async evaluate() { return ""; },
    async fill() {},
  };
  const sendButton = {
    async isVisible() { return true; },
    async isEnabled() { return true; },
    async click() {},
  };
  const worker = new ApolloChatGptBrowserWorker({
    sessionStore: { async saveBrowserState() {} },
  });
  worker.context = { async storageState() { return { cookies: [], origins: [] }; } };
  worker.page = {
    async goto() {},
    async evaluate() {},
    url() { return targetUrl; },
    locator(selector) {
      if (selector.includes("data-message-author-role")) {
        return { async count() { return 0; }, last() { return response; } };
      }
      return { last() { return composer; } };
    },
    getByRole() { return { last() { return sendButton; } }; },
    async waitForFunction() {},
  };

  const result = await worker.sendTask({
    prompt: "Complete the task",
    conversationUrl: targetUrl,
    completionMarker: marker,
    reviewMarker,
  });
  assert.equal(result.submitted, true);
  assert.equal(result.receipt.reply.length, 12000);
  assert.equal(result.receipt.reply.includes(marker), false, "the marker is beyond the stored receipt limit");
  assert.equal(result.receipt.completionMarkerObserved, true);
  assert.equal(result.receipt.reviewMarkerObserved, true);
  assert.equal(worker.busy, false);
});

test("assistant output must be stable after a generation signal before it is considered complete", () => {
  const keys = ["document", "window", "performance"];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  let now = 0;
  let stopVisible = true;
  let responseText = "partial response";
  const stopButton = {
    getAttribute(name) { return name === "aria-label" ? "Stop generating" : null; },
    innerText: "",
    getClientRects() { return [{}]; },
  };
  const document = {
    querySelectorAll(selector) {
      if (selector === "button") return stopVisible ? [stopButton] : [];
      if (selector.includes("data-message-author-role")) return [{ innerText: responseText }];
      return [];
    },
    querySelector() {
      return { hasAttribute() { return false; }, getAttribute() { return null; } };
    },
  };
  Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: document });
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: { getComputedStyle() { return { display: "block", visibility: "visible" }; } } });
  Object.defineProperty(globalThis, "performance", { configurable: true, writable: true, value: { now: () => now } });
  try {
    assert.equal(chatGptResponseSettled(100), false, "visible generation control proves the response is still running");
    stopVisible = false;
    assert.equal(chatGptResponseSettled(100), false, "idle UI still needs a quiet interval");
    now = 50;
    responseText = "partial response with final paragraph";
    assert.equal(chatGptResponseSettled(100), false, "new response text resets the quiet interval");
    now = 149;
    assert.equal(chatGptResponseSettled(100), false);
    now = 150;
    assert.equal(chatGptResponseSettled(100), true);
  } finally {
    for (const key of keys) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("fast responses without an observable generation button still require a longer stable interval", () => {
  const keys = ["document", "window", "performance"];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  let now = 0;
  const document = {
    querySelectorAll(selector) {
      if (selector.includes("data-message-author-role")) return [{ innerText: "completed response" }];
      return [];
    },
    querySelector() {
      return { hasAttribute() { return false; }, getAttribute() { return null; } };
    },
  };
  Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: document });
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: {} });
  Object.defineProperty(globalThis, "performance", { configurable: true, writable: true, value: { now: () => now } });
  try {
    assert.equal(chatGptResponseSettled(100), false);
    now = 7_999;
    assert.equal(chatGptResponseSettled(100), false);
    now = 8_000;
    assert.equal(chatGptResponseSettled(100), true);
  } finally {
    for (const key of keys) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("current OpenAI /u/login and /u/signup routes are recognized without a login button", () => {
  assert.equal(isChatGptLoginRequired("https://auth.openai.com/u/login/identifier"), true);
  assert.equal(isChatGptLoginRequired("https://auth.openai.com/u/login/password"), true);
  assert.equal(isChatGptLoginRequired("https://auth.openai.com/u/signup/identifier"), true);
  assert.equal(isChatGptLoginRequired("https://auth.openai.com/authorize"), false);
  assert.equal(isChatGptLoginRequired("https://chatgpt.com/c/example"), false);
});


test("browser scrolling moves to the tapped viewport point and bounds wheel deltas", async () => {
  const worker = fakeWorker();
  const calls = [];
  worker.page.mouse = {
    async move(x, y) { calls.push(["move", x, y]); },
    async wheel(deltaX, deltaY) { calls.push(["wheel", deltaX, deltaY]); },
  };
  const status = await worker.scroll(720, 500, 0, 640);
  assert.equal(status.healthy, true);
  assert.deepEqual(calls, [["move", 720, 500], ["wheel", 0, 640]]);
  await assert.rejects(worker.scroll(1441, 500, 0, 500), /coordinates/);
  await assert.rejects(worker.scroll(720, 500, 0, 1201), /delta/);
  await assert.rejects(worker.scroll(720, 500, 0, 0), /delta/);
});

test("known OAuth providers are healthy sign-in destinations and remain login-required", async () => {
  for (const url of [
    "https://accounts.google.com/signin/v2/identifier",
    "https://appleid.apple.com/auth/authorize",
    "https://login.microsoftonline.com/common/oauth2/authorize",
    "https://login.live.com/oauth20_authorize.srf",
  ]) {
    const status = await fakeWorker({ url }).status();
    assert.equal(status.healthy, true, url);
    assert.equal(status.loginRequired, true, url);
  }
});

test("browser navigation allows only the exact supported OAuth provider hosts", async () => {
  let currentUrl = "https://chatgpt.com/";
  const worker = fakeWorker({ url: currentUrl });
  worker.page.url = () => currentUrl;
  worker.page.goto = async url => { currentUrl = url; };
  const status = await worker.navigate("https://accounts.google.com/signin/v2/identifier");
  assert.equal(status.healthy, true);
  assert.equal(status.loginRequired, true);
  await assert.rejects(worker.navigate("https://example.com/"), /supported sign-in provider domains/);
});

test("manual browser controls cannot interfere with an active task dispatch", async () => {
  const worker = new ApolloChatGptBrowserWorker({});
  worker.busy = true;
  const rejected = error => error.statusCode === 409 && /manual controls are temporarily locked/.test(error.message);
  await assert.rejects(worker.navigate("https://chatgpt.com/"), rejected);
  await assert.rejects(worker.click(10, 10), rejected);
  await assert.rejects(worker.scroll(10, 10, 0, 100), rejected);
  await assert.rejects(worker.type("do not type during dispatch"), rejected);
  await assert.rejects(worker.press("Enter"), rejected);
});

test("browser session is persisted again after an OAuth navigation finishes", async () => {
  const previous = process.env.HMO_TEST_BROWSER_PATH;
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "apollo-bulletin-oauth-session-"));
  process.env.HMO_TEST_BROWSER_PATH = process.execPath;
  let currentUrl = "about:blank", cookieValue = "before-oauth", navigationHandler;
  const mainFrame = {};
  const saved = [];
  const page = {
    isClosed: () => false,
    url: () => currentUrl,
    title: async () => "ChatGPT",
    goto: async url => { currentUrl = url; },
    getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
    on: (event, handler) => { if (event === "framenavigated") navigationHandler = handler; },
    mainFrame: () => mainFrame,
    waitForLoadState: async state => { assert.equal(state, "domcontentloaded"); },
  };
  const context = {
    pages: () => [page],
    browser: () => ({ isConnected: () => true }),
    storageState: async () => ({ cookies: [{ name:"oauth-session", value:cookieValue, domain:"chatgpt.com", path:"/" }], origins:[] }),
    close: async () => {},
  };
  const worker = new ApolloChatGptBrowserWorker({
    profilePath: join(directory, "profile"),
    launch: async () => context,
    sessionStore: { async loadBrowserState() { return null; }, async saveBrowserState(state) { saved.push(state); } },
  });
  try {
    await worker.start();
    await worker.openLogin();
    cookieValue = "after-oauth";
    currentUrl = "https://chatgpt.com/";
    navigationHandler(mainFrame);
    await Promise.allSettled([...worker.sessionNavigationTasks]);
    await worker.sessionPersistTail;
    assert.ok(saved.some(state => state.cookies[0]?.value === "after-oauth"));
    assert.equal((await worker.status()).sessionPersistenceReady, true);
  } finally {
    await worker.close();
    await rm(directory, { recursive:true, force:true });
    if (previous === undefined) delete process.env.HMO_TEST_BROWSER_PATH; else process.env.HMO_TEST_BROWSER_PATH = previous;
  }
});
