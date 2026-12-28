/**
 * Voice functionality port: translate-then-speak, AI wake trigger, and
 * fullscreen decision, as pure plans the existing room/persona/broadcast
 * surfaces execute. No donor UI or base code is copied in.
 */
export interface VoiceTranslateTtsPlanV1 {
  action: "speak-translated" | "speak-original" | "skip";
  sourceText: string;
  targetLanguage: string;
  ttsText?: string;
  reason?: string;
}

/** Translate only when languages differ; never speak an empty translation. */
export function planVoiceTranslateTts(input: {
  text: string; sourceLanguage?: string; targetLanguage?: string; translatedText?: string; ttsEnabled: boolean;
}): VoiceTranslateTtsPlanV1 {
  const sourceText = input.text.trim().slice(0, 1000);
  const target = (input.targetLanguage ?? "en").trim().toLowerCase() || "en";
  const source = (input.sourceLanguage ?? "").trim().toLowerCase();
  if (!sourceText) return { action: "skip", sourceText, targetLanguage: target, reason: "empty" };
  if (!input.ttsEnabled) return { action: "skip", sourceText, targetLanguage: target, reason: "tts-disabled" };
  if (source && source === target) return { action: "speak-original", sourceText, targetLanguage: target, ttsText: sourceText };
  const translated = input.translatedText?.trim().slice(0, 1000);
  if (!translated) return { action: "skip", sourceText, targetLanguage: target, reason: "translation-pending" };
  return { action: "speak-translated", sourceText, targetLanguage: target, ttsText: translated };
}

/** AI trigger: wake name at start (optional @/punctuation), returns prompt. */
export function matchVoiceAiTrigger(text: string, wakeNames: string[]): { triggered: boolean; wakeName?: string; prompt: string } {
  const clean = text.trim();
  for (const raw of wakeNames) {
    const name = raw.trim().replace(/^@/, "");
    if (!name) continue;
    const match = clean.match(new RegExp(`^@?${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b[\\s,:-]*`, "i"));
    if (match) return { triggered: true, wakeName: name, prompt: clean.slice(match[0].length).trim() };
  }
  return { triggered: false, prompt: clean };
}

/** Fullscreen decision for the broadcast player pane. */
export function planVoiceFullscreen(input: {
  isFullscreen: boolean; isExpanded: boolean; requestFullscreenSupported: boolean; webkitEnterFullscreenSupported?: boolean;
}): { action: "exit-fullscreen" | "collapse" | "expand-and-request" | "expand-only" | "webkit-enter"; expanded: boolean } {
  if (input.isFullscreen) return { action: "exit-fullscreen", expanded: false };
  if (input.isExpanded) return { action: "collapse", expanded: false };
  if (input.requestFullscreenSupported) return { action: "expand-and-request", expanded: true };
  if (input.webkitEnterFullscreenSupported) return { action: "webkit-enter", expanded: true };
  return { action: "expand-only", expanded: true };
}

/** Room surface bundle: one decision object room/persona/broadcast execute. */
export function planVoiceRoomSurface(input: {
  text: string; sourceLanguage?: string; targetLanguage?: string; translatedText?: string;
  ttsEnabled: boolean; wakeNames: string[];
  isFullscreen: boolean; isExpanded: boolean; requestFullscreenSupported: boolean; webkitEnterFullscreenSupported?: boolean;
}) {
  const trigger = matchVoiceAiTrigger(input.text, input.wakeNames);
  return {
    trigger,
    speech: planVoiceTranslateTts({ ...input, text: trigger.triggered ? trigger.prompt : input.text }),
    fullscreen: planVoiceFullscreen(input),
  };
}
