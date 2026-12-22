// Server GIF lane (MT 2026-12-22): the phone-user motion lane.
// MT's verdict on the old server path: one 5s nightmare-morph clip,
// then ~24h of HF ZeroGPU cooldown — "thats not workable", and the
// local PC worker cannot help phone/console followers (shared RAM,
// no VRAM). His call: "even if its a short gif video not a mp4".
//
// So motion is made ON Node 2, strict $0, no HF quota burned:
// one still from the existing strict-free image chain (adult mode:
// AI Horde only, private HF Space explicitly disabled by the caller
// so no ZeroGPU minutes burn), then ffmpeg displacement animation
// on the tiny node — a living wobble/ripple/ember/sparkle loop,
// NOT Ken Burns pan/zoom (MT rejected that outright) and NOT a
// multi-still morph (that is what made the nightmare clip).
// 480px / 12fps / 3s / 128 colors matches the proven GIF recipe;
// a detailed test frame measured ~0.56 MiB and ~1.2s single-thread
// locally, so the 0.5 vCPU node pays seconds, serialized with the
// existing GIF conversion queue.
//
// True text-to-video on someone else's free GPU is the upgrade
// lane, not this one: Agnes agnes-video-2.5-flash is $0/s
// (limited-time Angel User Trial, 720P, 4-12s) and Zhipu BigModel
// CogVideoX-Flash is listed free on the China platform, while the
// existing ZAI key only reaches paid CogVideoX-3 ($0.20/video) on
// api.z.ai. Both need a NEW credential, which the repo rules say
// needs MT's explicit approval first — see
// workspace/gif-lane/FREE-VIDEO-LANE-2026-12-22.md. Until then this
// lane is the always-available floor: no quota, no cooldown, works
// from a phone.

export const SERVER_GIF_WIDTH = 480;
export const SERVER_GIF_FPS = 12;
export const SERVER_GIF_SECONDS = 3;
export const SERVER_GIF_MAX_COLORS = 128;

export type ServerGifEffect = "sway" | "ripple" | "ember" | "sparkle";

/** `!gif <description>` = server GIF; `!gif` alone = usage. */
export function parseGifCommand(text: string): { prompt: string } | undefined {
  const match = /^!gif(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return undefined;
  return { prompt: (match[1] ?? "").trim().slice(0, 2000) };
}

/** Pick the motion from the prompt's own words; sway is the floor. */
export function serverGifEffectForPrompt(prompt: string): ServerGifEffect {
  const text = prompt.toLowerCase();
  if (/\b(water|ocean|sea|wave|waves|rain|river|lake|pond|underwater|beach|surf|surfing|swim|swimming|waterfall|storm)\b/.test(text)) {
    return "ripple";
  }
  if (/\b(fire|flame|flames|lava|ember|embers|sunset|sunrise|campfire|dragon|volcano|hot)\b/.test(text)) {
    return "ember";
  }
  if (/\b(star|stars|magic|magical|neon|galaxy|space|cosmic|sparkle|sparkles|glitter|fairy|aurora|night sky)\b/.test(text)) {
    return "sparkle";
  }
  return "sway";
}

interface EffectDial {
  /** Displacement map gray range: 128 = no shift, ±N = ±N px. */
  lo: string;
  hi: string;
  xSpeed: string;
  ySpeed: string;
  blur: number;
  /** Post-displacement color motion (hue/brightness breathing). */
  grade: string;
}

const EFFECT_DIALS: Record<ServerGifEffect, EffectDial> = {
  // Gentle living-photo wobble: small shifts, slow maps.
  sway: {
    lo: "0x74", hi: "0x8c", xSpeed: "0.02", ySpeed: "0.015", blur: 18,
    grade: "hue=h='5*sin(2*PI*t/3)':s=1.03,eq=brightness='0.02*sin(2*PI*t/3)':eval=frame",
  },
  // Water: stronger horizontal displacement, faster maps.
  ripple: {
    lo: "0x68", hi: "0x98", xSpeed: "0.05", ySpeed: "0.03", blur: 12,
    grade: "hue=h='4*sin(2*PI*t/3)':s=1.05,eq=brightness='0.03*sin(2*PI*t/1.5)':eval=frame",
  },
  // Firelight: warm breathing on top of the wobble.
  ember: {
    lo: "0x70", hi: "0x90", xSpeed: "0.03", ySpeed: "0.04", blur: 14,
    grade: "hue=h='-6+6*sin(2*PI*t/1.5)':s=1.08,eq=brightness='0.04*sin(2*PI*t/1.5)':eval=frame",
  },
  // Magic/neon: hue drifts further, saturation pulses.
  sparkle: {
    lo: "0x72", hi: "0x8e", xSpeed: "0.025", ySpeed: "0.02", blur: 16,
    grade: "hue=h='14*sin(2*PI*t/3)':s='1.05+0.08*sin(2*PI*t/1.5)',eq=brightness='0.03*sin(2*PI*t/1.5)':eval=frame",
  },
};

/**
 * ffmpeg inputs for the animation: [0] looped still, [1]/[2]
 * animated gradient displacement maps sized to the scaled still.
 * Returned as argument fragments so the caller owns execFile.
 */
export function serverGifMapInputs(width: number, height: number, effect: ServerGifEffect): string[] {
  const dial = EFFECT_DIALS[effect];
  const size = `${width}x${height}`;
  return [
    "-f", "lavfi", "-t", String(SERVER_GIF_SECONDS),
    "-i", `gradients=s=${size}:c0=${dial.lo}${dial.lo.slice(2)}${dial.lo.slice(2)}:c1=${dial.hi}${dial.hi.slice(2)}${dial.hi.slice(2)}:c2=${dial.lo}${dial.lo.slice(2)}${dial.lo.slice(2)}:c3=${dial.hi}${dial.hi.slice(2)}${dial.hi.slice(2)}:speed=${dial.xSpeed}:r=${SERVER_GIF_FPS}`,
    "-f", "lavfi", "-t", String(SERVER_GIF_SECONDS),
    "-i", `gradients=s=${size}:c0=${dial.hi}${dial.hi.slice(2)}${dial.hi.slice(2)}:c1=${dial.lo}${dial.lo.slice(2)}${dial.lo.slice(2)}:c2=${dial.hi}${dial.hi.slice(2)}${dial.hi.slice(2)}:c3=${dial.lo}${dial.lo.slice(2)}${dial.lo.slice(2)}:speed=${dial.ySpeed}:r=${SERVER_GIF_FPS}`,
  ];
}

/** filter_complex graph: scale still -> displace -> grade -> GIF palette. */
export function serverGifFilter(width: number, height: number, effect: ServerGifEffect): string {
  const dial = EFFECT_DIALS[effect];
  return [
    `[0:v]scale=${width}:${height}:flags=lanczos,fps=${SERVER_GIF_FPS}[base]`,
    `[1:v]gblur=sigma=${dial.blur}[xmap]`,
    `[2:v]gblur=sigma=${dial.blur}[ymap]`,
    `[base][xmap][ymap]displace=edge=mirror,${dial.grade},split[s0][s1]`,
    `[s0]palettegen=max_colors=${SERVER_GIF_MAX_COLORS}[p]`,
    `[s1][p]paletteuse=dither=bayer:bayer_scale=5`,
  ].join(";");
}

/**
 * Scaled GIF dimensions for a still: width capped at 480, aspect
 * kept, both sides even (displacement maps must match exactly).
 * Tiny stills are never upscaled past 2x.
 */
export function serverGifDimensions(
  sourceWidth: number, sourceHeight: number,
): { width: number; height: number } {
  const safeW = Math.max(16, Math.floor(sourceWidth) || SERVER_GIF_WIDTH);
  const safeH = Math.max(16, Math.floor(sourceHeight) || SERVER_GIF_WIDTH);
  const scale = Math.min(SERVER_GIF_WIDTH / safeW, 2);
  const even = (value: number) => Math.max(16, Math.round(value / 2) * 2);
  return { width: even(safeW * scale), height: even(safeH * scale) };
}

export function serverGifProviderLabel(effect: ServerGifEffect): string {
  return `server-gif/${effect}`;
}
