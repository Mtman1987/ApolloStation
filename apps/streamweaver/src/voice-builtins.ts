/**
 * Donor Voice Commander built-in spoken triggers
 * (streamweaver dashboard/voice-commander.tsx): phrases that act directly
 * instead of falling through to the assistant or channel dictation.
 */
export type StreamWeaverVoiceBuiltinV1 =
  | { action: "clip" }
  | { action: "brb-start" }
  | { action: "brb-stop" }
  | { action: "voice-shoutout"; username: string }
  | { action: "translation"; enabled: boolean };

export function detectStreamWeaverVoiceBuiltin(message: unknown): StreamWeaverVoiceBuiltinV1 | null {
  const text = String(message ?? "").trim().toLowerCase().replace(/[.!?]+$/g, "").replace(/\s+/g, " ");
  if (!text) return null;
  if (/^(clip (that|it|this)|make a clip|create a clip)$/.test(text)) return { action: "clip" };
  if (/^(be right back|brb|start brb|go brb)$/.test(text)) return { action: "brb-start" };
  if (/^(i'?m back|i am back|stop brb|end brb|back from brb)$/.test(text)) return { action: "brb-stop" };
  if (/^translation (on|enable|enabled|start)$/.test(text)) return { action: "translation", enabled: true };
  if (/^translation (off|disable|disabled|stop)$/.test(text)) return { action: "translation", enabled: false };
  const shoutout = text.match(/^(?:shout ?out|shoutout to|give a shout ?out to)\s+@?([a-z0-9_]{1,25})$/);
  if (shoutout?.[1]) return { action: "voice-shoutout", username: shoutout[1] };
  return null;
}
