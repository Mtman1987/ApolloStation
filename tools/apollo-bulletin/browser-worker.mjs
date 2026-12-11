import { mkdir, access } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { chromium as playwrightChromium } from "playwright";
import { localBrowserPath } from "../../scripts/setup-local-browser.mjs";
import { hasStandaloneMarker } from "./completion-marker.mjs";

const DEFAULT_TEST_ORIGIN = process.env.APOLLO_BROWSER_ALLOWED_ORIGIN || process.env.APOLLO_BULLETIN_PUBLIC_URL || "https://apollo-node-1.hostless.app";
const OPENAI_HOSTS = ["chatgpt.com", "auth.openai.com", "openai.com"];
const AUTH_PROVIDER_HOSTS = new Set(["accounts.google.com", "appleid.apple.com", "login.microsoftonline.com", "login.live.com"]);
export function isAllowedChatGptBrowserHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return OPENAI_HOSTS.some(domain => host === domain || host.endsWith("." + domain)) || AUTH_PROVIDER_HOSTS.has(host);
}

export function normalizeChatGptConversationUrl(value) {
  if (typeof value !== "string" || !value.trim()) throw new Error("An exact ChatGPT conversation URL is required");
  let target;
  try { target = new URL(value); } catch { throw new Error("Enter a valid ChatGPT conversation URL"); }
  if (target.origin !== "https://chatgpt.com" || !/^\/c\/[A-Za-z0-9-]+$/.test(target.pathname) || target.search || target.hash) {
    throw new Error("Use the exact https://chatgpt.com/c/<conversation-id> URL without query parameters or fragments");
  }
  return target.href;
}

export function isChatGptLoginRequired(url, loginControlVisible = false) {
  if (loginControlVisible) return true;
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  if (AUTH_PROVIDER_HOSTS.has(parsed.hostname.toLowerCase())) return true;
  // OpenAI's hosted login uses /u/login/identifier and signup uses
  // /u/signup/identifier; neither contains a literal "log-in" path.
  return /(?:^|\/)(?:u\/)?(?:login|signup|log-?in|sign-?in)(?:\/|$)/i.test(parsed.pathname);
}

export function chatGptResponseSettled(quietMs = 4_000) {
  const stopVisible = [...document.querySelectorAll("button")].some(button => {
    if (!/stop generating/i.test((button.getAttribute("aria-label") || button.innerText || "").trim())) return false;
    const style = window.getComputedStyle(button);
    return style.display !== "none" && style.visibility !== "hidden" && button.getClientRects().length > 0;
  });
  const composerElement = document.querySelector("#prompt-textarea,[contenteditable='true'][data-testid*='composer'],[contenteditable='true'][id*='prompt'],textarea");
  const composerReady = Boolean(composerElement && !composerElement.hasAttribute("disabled") && composerElement.getAttribute("aria-disabled") !== "true");
  const assistantMessages = [...document.querySelectorAll("[data-message-author-role='assistant']")];
  const responseText = String(assistantMessages.at(-1)?.innerText || "").trim();
  const now = performance.now();
  const state = window.__apolloBulletinResponseState || {
    sawBusy: false,
    sawTextChange: false,
    lastText: null,
    stableSince: now,
  };

  if (stopVisible || !composerReady) {
    state.sawBusy = true;
    state.lastText = responseText;
    state.stableSince = now;
    window.__apolloBulletinResponseState = state;
    return false;
  }
  if (!responseText) {
    state.lastText = "";
    state.stableSince = now;
    window.__apolloBulletinResponseState = state;
    return false;
  }
  if (state.lastText !== responseText) {
    if (state.lastText !== null && state.lastText !== "") state.sawTextChange = true;
    state.lastText = responseText;
    state.stableSince = now;
  }
  window.__apolloBulletinResponseState = state;
  const requiredQuietMs = state.sawBusy || state.sawTextChange ? quietMs : Math.max(quietMs, 8_000);
  return now - state.stableSince >= requiredQuietMs;
}

export class ApolloChatGptBrowserWorker {
  constructor({ profilePath = process.env.APOLLO_BROWSER_PROFILE_PATH || "/tmp/apollo-browser-profile", allowedOrigin = DEFAULT_TEST_ORIGIN, now = () => Date.now(), launch = playwrightChromium.launchPersistentContext.bind(playwrightChromium), sessionStore }) {
    this.profilePath = resolve(profilePath);
    this.allowedOrigin = new URL(allowedOrigin).origin;
    this.now = now;
    this.launch = launch;
    this.context = undefined;
    this.page = undefined;
    this.busy = false;
    this.lastReceipt = undefined;
    this.sessionStore = sessionStore;
    this.sessionPersistedAt = null;
    this.sessionPersistenceFailed = false;
    this.sessionPersistTail = Promise.resolve();
    this.sessionNavigationTasks = new Set();
  }

  async start() {
    await mkdir(dirname(this.profilePath), { recursive: true, mode: 0o700 });
    try { await access(this.profilePath); } catch { await mkdir(this.profilePath, { recursive: true, mode: 0o700 }); }
    const executablePath = await localBrowserPath();
    const storageState = await this.sessionStore?.loadBrowserState?.();
    this.context = await this.launch(this.profilePath, {
      ...(storageState ? { storageState } : {}),
      executablePath,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
      viewport: { width: 1440, height: 1000 },
      acceptDownloads: false,
    });
    this.page = this.context.pages()[0] ?? await this.context.newPage();
    this.#watchSessionNavigation();
    return this.status();
  }

  async openLogin() {
    const page = this.#requirePage();
    await page.goto("https://chatgpt.com/", { waitUntil: "domcontentloaded", timeout: 60_000 });
    await this.#persistSession();
    return this.status();
  }

  async isHealthy() {
    if (!this.context || !this.page) return false;
    try {
      if (this.page.isClosed()) return false;
      const browser = this.context.browser?.();
      if (!browser || typeof browser.isConnected !== "function" || !browser.isConnected()) return false;
      const host = new URL(this.page.url()).hostname.toLowerCase();
      return isAllowedChatGptBrowserHost(host);
    } catch {
      return false;
    }
  }

  async status() {
    const healthy = await this.isHealthy();
    const sessionPersistenceReady = Boolean(this.sessionStore?.saveBrowserState && this.sessionPersistedAt !== null && !this.sessionPersistenceFailed);
    const page = this.page;
    if (!page || page.isClosed()) {
      return { connected: false, healthy: false, loginRequired: null, sessionPersistenceReady, lastSessionPersistedAt: this.sessionPersistedAt, url: "", title: "", busy: this.busy, lastReceipt: this.lastReceipt, profilePath: this.profilePath };
    }
    try {
      const url = page.url();
      const title = await page.title().catch(() => "");
      const loginButtonVisible = await page.getByRole("button", { name: /log in|sign up|sign in/i }).first().isVisible().catch(() => false);
      const loginLinkVisible = await page.getByRole("link", { name: /log in|sign up|sign in/i }).first().isVisible().catch(() => false);
      const loginRequired = isChatGptLoginRequired(url, loginButtonVisible || loginLinkVisible);
      return { connected: healthy, healthy, loginRequired, sessionPersistenceReady, lastSessionPersistedAt: this.sessionPersistedAt, url, title, busy: this.busy, lastReceipt: this.lastReceipt, profilePath: this.profilePath };
    } catch {
      return { connected: false, healthy: false, loginRequired: null, sessionPersistenceReady, lastSessionPersistedAt: this.sessionPersistedAt, url: "", title: "", busy: this.busy, lastReceipt: this.lastReceipt, profilePath: this.profilePath };
    }
  }

  async navigate(targetUrl) {
    this.#assertIdle();
    const target = new URL(targetUrl);
    if (target.protocol !== "https:" || !isAllowedChatGptBrowserHost(target.hostname)) throw new Error("Browser navigation is limited to ChatGPT, OpenAI, and supported sign-in provider domains");
    await this.#requirePage().goto(target.href, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await this.#persistSession();
    return this.status();
  }

  async screenshot() {
    const page = this.#requirePage();
    return page.screenshot({ type: "png", fullPage: false });
  }

  async click(x, y) {
    this.#assertIdle();
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 1440 || y > 1000) {
      throw new Error("Browser click coordinates are outside the managed viewport");
    }
    const page = this.#requirePage();
    await page.mouse.click(x, y);
    await this.#persistSession();
    return this.status();
  }

  async scroll(x, y, deltaX = 0, deltaY = 0) {
    this.#assertIdle();
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 1440 || y > 1000) {
      throw new Error("Browser scroll coordinates are outside the managed viewport");
    }
    if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY) || Math.abs(deltaX) > 1200 || Math.abs(deltaY) > 1200 || (deltaX === 0 && deltaY === 0)) {
      throw new Error("Browser scroll delta must be non-zero and within 1200 pixels");
    }
    const page = this.#requirePage();
    await page.mouse.move(x, y);
    await page.mouse.wheel(deltaX, deltaY);
    return this.status();
  }

  async type(text) {
    this.#assertIdle();
    if (typeof text !== "string" || text.length > 4000) throw new Error("Browser input must be text no longer than 4000 characters");
    await this.#requirePage().keyboard.insertText(text);
    await this.#persistSession();
    return this.status();
  }

  async press(key) {
    this.#assertIdle();
    if (!["Enter", "Tab", "Escape", "Backspace", "ArrowUp", "ArrowDown"].includes(key)) {
      throw new Error("That keyboard action is not allowed in the browser control surface");
    }
    await this.#requirePage().keyboard.press(key);
    await this.#persistSession();
    return this.status();
  }

  async sendTask(task) {
    if (this.busy) throw new Error("The dedicated ChatGPT browser is already handling a task");
    if (!task || typeof task.prompt !== "string" || !task.prompt.trim()) throw new Error("Task prompt is missing");
    const targetUrl = normalizeChatGptConversationUrl(task.conversationUrl);
    this.busy = true;
    let clickAttempted = false;
    try {
      const page = this.#requirePage();
      await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
      if (normalizeChatGptConversationUrl(page.url()) !== targetUrl) {
        throw new Error("ChatGPT redirected away from the exact target conversation; refusing to send");
      }
      const composer = page.locator("#prompt-textarea,[contenteditable='true'][data-testid*='composer'],[contenteditable='true'][id*='prompt'],textarea").last();
      await composer.waitFor({ state: "visible", timeout: 20_000 });
      const existingDraft = await composer.evaluate(element => {
        if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) return element.value;
        return element.innerText || element.textContent || "";
      });
      if (String(existingDraft).trim()) throw new Error("The ChatGPT composer contains an unsent draft; it was left untouched");
      const assistantMessages = page.locator("[data-message-author-role='assistant']");
      const before = await assistantMessages.count();
      const sendButton = page.getByRole("button", { name: /send prompt|send message|send/i }).last();
      if (!(await sendButton.isVisible().catch(() => false))) throw new Error("A visible ChatGPT Send button was not found");
      await composer.fill(task.prompt);
      await page.waitForFunction(() => {
        const buttons = [...document.querySelectorAll("button")];
        const send = buttons.filter(button => /^(send|send prompt|send message)$/i.test((button.getAttribute("aria-label") || button.innerText || "").trim())).at(-1);
        return Boolean(send && !send.disabled && send.getAttribute("aria-disabled") !== "true");
      }, null, { timeout: 8_000 });
      if (!(await sendButton.isVisible().catch(() => false)) || !(await sendButton.isEnabled().catch(() => false))) {
        throw new Error("ChatGPT Send did not become visibly enabled after filling the empty composer");
      }
      await page.evaluate(() => { delete window.__apolloBulletinResponseState; });
      const submittedAt = this.now();
      clickAttempted = true;
      await sendButton.click();
      await this.#persistSession();
      await page.waitForFunction(
        previous => document.querySelectorAll("[data-message-author-role='assistant']").length > previous,
        before,
        { timeout: 120_000 },
      );
      const response = assistantMessages.last();
      await response.waitFor({ state: "visible", timeout: 10_000 });
      await page.waitForFunction(chatGptResponseSettled, 4_000, { timeout: 120_000, polling: 500 });
      await page.evaluate(() => { delete window.__apolloBulletinResponseState; });
      if (normalizeChatGptConversationUrl(page.url()) !== targetUrl) {
        throw new Error("The ChatGPT conversation changed while the response was being generated");
      }
      const fullReply = (await response.innerText()).trim();
      if (!fullReply) throw new Error("ChatGPT response was empty; manual review required");
      // Detect the marker before bounding the receipt text; long responses must not hide completion.
      const completionMarkerObserved = hasStandaloneMarker(fullReply, task.completionMarker);
      const reviewMarkerObserved = hasStandaloneMarker(fullReply, task.reviewMarker);
      const reply = fullReply.slice(0, 12000);
      const receipt = { provider: "chatgpt-visible-ui", submittedAt, receivedAt: this.now(), conversationUrl: targetUrl, reply, completionMarkerObserved, reviewMarkerObserved };
      this.lastReceipt = receipt;
      return { submitted: true, receipt, reason: "ChatGPT response observed in the exact conversation" };
    } catch (error) {
      return { submitted: false, reason: (clickAttempted ? "browser-dispatch-uncertain-no-retry: " : "browser-dispatch-blocked: ") + String(error?.message || error).slice(0, 500) };
    } finally {
      this.busy = false;
    }
  }

  async close() {
    await Promise.allSettled([...this.sessionNavigationTasks]);
    await this.sessionPersistTail;
    try { await this.#persistSession(); }
    catch { console.warn("[apollo-bulletin] Final browser session persistence failed during shutdown"); }
    if (this.context) await this.context.close();
    this.context = undefined;
    this.page = undefined;
  }

  #watchSessionNavigation() {
    const page = this.page;
    if (!page || typeof page.on !== "function" || typeof page.mainFrame !== "function" || typeof page.waitForLoadState !== "function") return;
    page.on("framenavigated", frame => {
      if (frame !== page.mainFrame()) return;
      const task = page.waitForLoadState("domcontentloaded", { timeout: 10_000 })
        .then(() => this.#persistSession())
        .catch(error => {
          this.sessionPersistenceFailed = true;
          const message = error instanceof Error ? error.message.replace(/Bearer\s+\S+/gi, "Bearer [redacted]") : "unknown error";
          console.warn("[apollo-bulletin] Browser session persistence after navigation failed:", message.slice(0, 200));
        });
      this.sessionNavigationTasks.add(task);
      void task.finally(() => this.sessionNavigationTasks.delete(task));
    });
  }

  async #persistSession() {
    if (!this.sessionStore?.saveBrowserState || !this.context) return;
    const operation = this.sessionPersistTail.then(async () => {
      if (!this.context) return;
      const state = await this.context.storageState({ indexedDB: true });
      await this.sessionStore.saveBrowserState(state);
      this.sessionPersistedAt = this.now();
      this.sessionPersistenceFailed = false;
    });
    this.sessionPersistTail = operation.catch(() => {});
    try { await operation; }
    catch (error) {
      this.sessionPersistenceFailed = true;
      throw error;
    }
  }

  #assertIdle() {
    if (this.busy) throw Object.assign(new Error("The dedicated ChatGPT browser is processing a Bulletin task; manual controls are temporarily locked"), { statusCode: 409 });
  }

  #requirePage() {
    if (!this.context || !this.page) throw new Error("Dedicated ChatGPT browser is not started");
    return this.page;
  }
}

export async function createApolloChatGptBrowserWorkerFromEnvironment(environment = process.env, { sessionStore } = {}) {
  const profilePath = environment.APOLLO_BROWSER_PROFILE_PATH || "/tmp/apollo-browser-profile";
  const worker = new ApolloChatGptBrowserWorker({ profilePath, sessionStore, allowedOrigin: environment.APOLLO_BROWSER_ALLOWED_ORIGIN || environment.APOLLO_BULLETIN_PUBLIC_URL || "https://apollo-node-1.hostless.app" });
  await worker.start();
  return { enabled: true, worker };
}
