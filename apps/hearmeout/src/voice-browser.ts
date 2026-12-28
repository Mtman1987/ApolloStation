import { planVoiceRoomSurface } from "./voice-translate-tts.js";

/**
 * Browser executor for the Voice room-surface plan (translate-then-speak,
 * AI wake trigger, fullscreen). The plan stays pure in voice-translate-tts;
 * this module is the only place that touches speechSynthesis, the optional
 * browser Translator API, and the existing watch-pane/console DOM, so the
 * room UI itself is unchanged. No donor UI or base code is copied in.
 */
export interface VoiceBrowserInput {
  text: string;
  sourceLanguage?: string;
  targetLanguage?: string;
  translatedText?: string;
  ttsEnabled?: boolean;
  wakeNames?: string[];
  isFullscreen?: boolean;
  isExpanded?: boolean;
  requestFullscreenSupported?: boolean;
  webkitEnterFullscreenSupported?: boolean;
}

export interface VoiceBrowserDeps {
  speak(text: string, language: string): void;
  translate?(text: string, sourceLanguage: string, targetLanguage: string): Promise<string>;
  onTrigger?(trigger: { triggered: boolean; wakeName?: string; prompt: string }): void;
  applyFullscreen?(fullscreen: { action: string; expanded: boolean }): void | Promise<void>;
}

type VoicePlan = ReturnType<typeof planVoiceRoomSurface>;

/**
 * Execute one plan. Speech/trigger always run; fullscreen only runs when
 * the caller asks for it, so speaking a reply never resizes the player.
 * When translation is pending and a translator is available, translate the
 * (wake-stripped) prompt once and re-plan; never speak an empty translation.
 */
export async function executeVoiceSurface(
  input: VoiceBrowserInput,
  deps: VoiceBrowserDeps,
  options: { fullscreen?: boolean } = {},
): Promise<VoicePlan> {
  const planInput = {
    text: input.text ?? "",
    ...(input.sourceLanguage ? { sourceLanguage: input.sourceLanguage } : {}),
    ...(input.targetLanguage ? { targetLanguage: input.targetLanguage } : {}),
    ...(input.translatedText ? { translatedText: input.translatedText } : {}),
    ttsEnabled: input.ttsEnabled ?? true,
    wakeNames: input.wakeNames ?? [],
    isFullscreen: Boolean(input.isFullscreen),
    isExpanded: Boolean(input.isExpanded),
    requestFullscreenSupported: Boolean(input.requestFullscreenSupported),
    ...(input.webkitEnterFullscreenSupported ? { webkitEnterFullscreenSupported: true } : {}),
  };
  let plan = planVoiceRoomSurface(planInput);
  if (plan.trigger.triggered) deps.onTrigger?.(plan.trigger);
  if (plan.speech.action === "skip" && plan.speech.reason === "translation-pending" && deps.translate) {
    const source = (input.sourceLanguage ?? "").trim().toLowerCase();
    try {
      const translatedText = await deps.translate(plan.speech.sourceText, source, plan.speech.targetLanguage);
      if (translatedText.trim()) plan = planVoiceRoomSurface({ ...planInput, translatedText });
    } catch { /* translation unavailable: stay silent rather than speak untranslated */ }
  }
  if (plan.speech.ttsText) deps.speak(plan.speech.ttsText, plan.speech.targetLanguage);
  if (options.fullscreen) await deps.applyFullscreen?.(plan.fullscreen);
  return plan;
}

/**
 * Room-surface wiring, owned by the persona player in the RTC bundle.
 * Existing surfaces talk to it with window events, matching the
 * hmo:participant-speaking / hmo:open-watch pattern already in use:
 *  - hmo:voice-trigger-check {text, wakeNames} -> detail.prompt/triggered
 *    are filled in synchronously so persona talk can strip the wake name.
 *  - hmo:voice-surface {text, sourceLanguage, targetLanguage,
 *    translatedText, ttsEnabled} -> translate/TTS a reply locally.
 *  - hmo:voice-fullscreen -> toggle the existing watch pane fullscreen.
 */
export class HearMeOutVoiceBrowser {
  private attached = false;
  private readonly onTriggerCheck = (event: Event) => {
    if (!this.options.enabled()) return;
    const detail = (event as CustomEvent).detail as
      { text?: string; wakeNames?: string[]; triggered?: boolean; wakeName?: string; prompt?: string } | undefined;
    if (!detail || typeof detail.text !== "string") return;
    const plan = planVoiceRoomSurface({
      text: detail.text, ttsEnabled: false,
      wakeNames: detail.wakeNames?.length ? detail.wakeNames : this.options.wakeNames(),
      isFullscreen: false, isExpanded: false, requestFullscreenSupported: false,
    });
    detail.triggered = plan.trigger.triggered;
    if (plan.trigger.wakeName) detail.wakeName = plan.trigger.wakeName;
    detail.prompt = plan.trigger.prompt;
  };
  private readonly onSurface = (event: Event) => {
    if (!this.options.enabled()) return;
    const detail = (event as CustomEvent).detail as VoiceBrowserInput | undefined;
    if (detail && typeof detail.text === "string") void this.handleText(detail);
  };
  private readonly onFullscreenChange = () => {
    if (!document.fullscreenElement) this.fullscreenTarget()?.classList.remove("hmo-player-expanded");
  };
  private readonly onFullscreen = () => {
    if (this.options.enabled()) void this.toggleFullscreen();
  };

  constructor(private options: { wakeNames(): string[]; enabled(): boolean }) {}

  attach() {
    if (this.attached || typeof window === "undefined") return;
    this.attached = true;
    window.addEventListener("hmo:voice-trigger-check", this.onTriggerCheck);
    window.addEventListener("hmo:voice-surface", this.onSurface);
    window.addEventListener("hmo:voice-fullscreen", this.onFullscreen);
    document.addEventListener("fullscreenchange", this.onFullscreenChange);
    (window as unknown as { HearMeOutVoice?: HearMeOutVoiceBrowser }).HearMeOutVoice = this;
  }

  detach() {
    if (!this.attached || typeof window === "undefined") return;
    this.attached = false;
    window.removeEventListener("hmo:voice-trigger-check", this.onTriggerCheck);
    window.removeEventListener("hmo:voice-surface", this.onSurface);
    window.removeEventListener("hmo:voice-fullscreen", this.onFullscreen);
    document.removeEventListener("fullscreenchange", this.onFullscreenChange);
  }

  handleText(input: VoiceBrowserInput): Promise<VoicePlan> {
    return executeVoiceSurface(
      { ...input, wakeNames: input.wakeNames?.length ? input.wakeNames : this.options.wakeNames() },
      {
        speak: (text, language) => this.speak(text, language),
        translate: (text, source, target) => this.translate(text, source, target),
        onTrigger: trigger => window.dispatchEvent(new CustomEvent("hmo:voice-trigger", { detail: trigger })),
      },
    );
  }

  toggleFullscreen(): Promise<VoicePlan> {
    const target = this.fullscreenTarget();
    const video = target?.querySelector("video") as
      (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null | undefined;
    return executeVoiceSurface(
      {
        text: "", ttsEnabled: false, wakeNames: [],
        isFullscreen: Boolean(document.fullscreenElement),
        isExpanded: Boolean(target?.classList.contains("hmo-player-expanded")),
        requestFullscreenSupported: Boolean(target?.requestFullscreen),
        webkitEnterFullscreenSupported: Boolean(video?.webkitEnterFullscreen),
      },
      { speak: () => {}, applyFullscreen: fullscreen => this.applyFullscreen(fullscreen) },
      { fullscreen: true },
    );
  }

  private fullscreenTarget(): HTMLElement | null {
    return document.querySelector<HTMLElement>("[data-hmo-watch-pane]:not([hidden])")
      ?? document.querySelector<HTMLElement>(".hmo-console");
  }

  private async applyFullscreen(fullscreen: { action: string; expanded: boolean }) {
    const target = this.fullscreenTarget();
    if (!target) return;
    target.classList.toggle("hmo-player-expanded", fullscreen.expanded);
    target.dataset.hmoVoiceFullscreen = fullscreen.action;
    try {
      if (fullscreen.action === "exit-fullscreen") await document.exitFullscreen();
      else if (fullscreen.action === "expand-and-request") await target.requestFullscreen();
      else if (fullscreen.action === "webkit-enter") {
        const video = target.querySelector("video") as
          (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
        video?.webkitEnterFullscreen?.();
      }
    } catch { /* expanded class remains as the fallback, as in the broadcast window */ }
    window.dispatchEvent(new CustomEvent("hmo:voice-fullscreen-changed", { detail: fullscreen }));
  }

  private speak(text: string, language: string) {
    if (typeof speechSynthesis === "undefined" || typeof SpeechSynthesisUtterance === "undefined") return;
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = language;
    const voice = speechSynthesis.getVoices().find(item => item.lang.toLowerCase().startsWith(language));
    if (voice) utterance.voice = voice;
    speechSynthesis.speak(utterance);
  }

  private async translate(text: string, sourceLanguage: string, targetLanguage: string): Promise<string> {
    const Translator = (window as unknown as {
      Translator?: { create(options: { sourceLanguage: string; targetLanguage: string }):
        Promise<{ translate(text: string): Promise<string> }> };
    }).Translator;
    if (!Translator || !sourceLanguage) throw new Error("Browser translation is unavailable");
    const translator = await Translator.create({ sourceLanguage, targetLanguage });
    return translator.translate(text);
  }
}
