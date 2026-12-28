import test from "node:test"; import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const voice = await import("../apps/hearmeout/dist/voice-browser.js").catch(() => null);
const talk = await import("../apps/hearmeout/dist/persona-talk-client.js").catch(() => null);

test("Voice browser executor: wake trigger + translated TTS, fullscreen only on request", async (t) => {
  if (!voice) return t.skip("dist not built");
  const spoken = [], triggers = [], fullscreen = [];
  const deps = {
    speak: (text, lang) => spoken.push([text, lang]),
    onTrigger: trigger => triggers.push(trigger),
    applyFullscreen: fs => fullscreen.push(fs),
  };
  const plan = await voice.executeVoiceSurface(
    { text: "Athena, hola", wakeNames: ["Athena"], sourceLanguage: "es", targetLanguage: "en",
      translatedText: "hello", requestFullscreenSupported: true }, deps);
  assert.equal(plan.trigger.triggered, true);
  assert.equal(plan.speech.action, "speak-translated");
  assert.deepEqual(spoken, [["hello", "en"]]);
  assert.equal(triggers[0].prompt, "hola");
  assert.deepEqual(fullscreen, []); // speaking never resizes the player

  await voice.executeVoiceSurface(
    { text: "", ttsEnabled: false, requestFullscreenSupported: true }, deps, { fullscreen: true });
  assert.deepEqual(fullscreen, [{ action: "expand-and-request", expanded: true }]);
});

test("Voice browser executor: pending translation uses translator, failure stays silent", async (t) => {
  if (!voice) return t.skip("dist not built");
  const spoken = [];
  const plan = await voice.executeVoiceSurface(
    { text: "hola", sourceLanguage: "es", targetLanguage: "en" },
    { speak: (text, lang) => spoken.push([text, lang]),
      translate: async (text, source, target) => { assert.deepEqual([text, source, target], ["hola", "es", "en"]); return "hello"; } });
  assert.equal(plan.speech.action, "speak-translated");
  assert.deepEqual(spoken, [["hello", "en"]]);

  const silent = [];
  const failed = await voice.executeVoiceSurface(
    { text: "hola", sourceLanguage: "es", targetLanguage: "en" },
    { speak: text => silent.push(text), translate: async () => { throw new Error("unavailable"); } });
  assert.equal(failed.speech.reason, "translation-pending");
  assert.deepEqual(silent, []);

  const original = [];
  await voice.executeVoiceSurface(
    { text: "hello", sourceLanguage: "en", targetLanguage: "en" },
    { speak: (text, lang) => original.push([text, lang]) });
  assert.deepEqual(original, [["hello", "en"]]);

  const disabled = [];
  await voice.executeVoiceSurface(
    { text: "hello", sourceLanguage: "en", targetLanguage: "en", ttsEnabled: false },
    { speak: text => disabled.push(text) });
  assert.deepEqual(disabled, []);
});

test("Voice browser executor: fullscreen plan actions reach the surface", async (t) => {
  if (!voice) return t.skip("dist not built");
  const cases = [
    [{ isFullscreen: true }, "exit-fullscreen"],
    [{ isExpanded: true }, "collapse"],
    [{ requestFullscreenSupported: true }, "expand-and-request"],
    [{ webkitEnterFullscreenSupported: true }, "webkit-enter"],
    [{}, "expand-only"],
  ];
  for (const [input, action] of cases) {
    const applied = [];
    await voice.executeVoiceSurface(
      { text: "", ttsEnabled: false, ...input },
      { speak: () => { throw new Error("must not speak"); }, applyFullscreen: fs => applied.push(fs.action) },
      { fullscreen: true });
    assert.deepEqual(applied, [action]);
  }
});

test("Voice browser wiring: persona talk strips wake name, text-only reply goes to local TTS", async (t) => {
  if (!voice || !talk) return t.skip("dist not built");
  const win = new EventTarget();
  const surfaces = [];
  win.addEventListener("hmo:voice-surface", event => surfaces.push(event.detail));
  globalThis.window = win;
  globalThis.document = { addEventListener() {}, removeEventListener() {}, fullscreenElement: null };
  const browser = new voice.HearMeOutVoiceBrowser({ wakeNames: () => ["Athena"], enabled: () => true });
  browser.attach();
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push([url, JSON.parse(init.body)]);
    return { ok: true, json: async () => ({ reply: "hola de nuevo", sourceLanguage: "es",
      translatedReply: "hello again", sharedRoomAudio: false }) };
  };
  try {
    eval(talk.HEARMEOUT_PERSONA_TALK_BROWSER_JS);
    const listeners = {};
    const button = { disabled: false, textContent: "Send",
      addEventListener: (name, fn) => { listeners[name] = fn; } };
    const input = { value: "Athena, hola" };
    const status = { textContent: "" };
    win.HearMeOutPersonaTalk.attachSend(button, input, status,
      { roomId: "room1", personaId: "athena", displayName: "Athena", speech: { synthesis: true } });
    await listeners.click();
    assert.equal(calls[0][1].message, "hola"); // wake name stripped before invoke
    assert.equal(input.value, ""); // raw typed text still cleared
    assert.equal(surfaces.length, 1);
    assert.equal(surfaces[0].translatedText, "hello again");
    assert.equal(surfaces[0].sourceLanguage, "es");
  } finally {
    browser.detach();
    delete globalThis.window; delete globalThis.document; delete globalThis.fetch;
  }
});

test("Voice browser wiring: room surface and watch pane use the existing UI", async () => {
  const room = await readFile(new URL("../apps/hearmeout/src/room-persona-browser.ts", import.meta.url), "utf8");
  assert.match(room, /HearMeOutVoiceBrowser/);
  assert.match(room, /this\.voice\.attach\(\)/);
  assert.match(room, /voice\?\.wakeNames/);
  const web = await readFile(new URL("../apps/hearmeout/src/web-server-v3.ts", import.meta.url), "utf8");
  assert.match(web, /Fullscreen watch player/);
  assert.match(web, /hmo:voice-fullscreen/);
});
