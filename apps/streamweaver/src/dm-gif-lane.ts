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
  /** Post-displacement breathing (brightness/saturation only, never hue). */
  grade: string;
}

// Dials tightened 2026-12-22 after the Bailey example: the first
// ember pass at ±16px plus a hue grade produced red/green
// chromatic ghosting, doubled edges, and red-looking eyes. Every
// effect now stays within ±8px, maps are forced true grayscale
// (format=gray in serverGifFilter, so chroma subsampling in the
// gradient source cannot leak color into the displacement), and
// breathing is brightness/saturation only — hue shifting is what
// turned eyes red, so it is gone entirely.
//
// Dials calmed again 2026-12-23: MT's verdict on the shipped
// settings was "image is shaky" — whole-frame displacement at
// ±6–8px with fast gradient maps reads as the picture shaking,
// not as living motion, especially on faces. Amplitudes are now
// roughly half (±3px sway floor, ±5px strongest) and the map
// speeds are cut by about a third to a half, so the loop reads
// as a slow drift/breathing instead of a wobble. The ±8px test
// cap from the ghosting fix still holds with room to spare.
const EFFECT_DIALS: Record<ServerGifEffect, EffectDial> = {
  // Gentle living-photo drift: ±3px, slow maps.
  sway: {
    lo: "0x7d", hi: "0x83", xSpeed: "0.01", ySpeed: "0.008", blur: 18,
    grade: "eq=brightness='0.008*sin(2*PI*t/3)':saturation=1.01:eval=frame",
  },
  // Water: the strongest dial, now ±5px and slower.
  ripple: {
    lo: "0x7b", hi: "0x85", xSpeed: "0.035", ySpeed: "0.02", blur: 12,
    grade: "eq=brightness='0.015*sin(2*PI*t/1.5)':saturation=1.02:eval=frame",
  },
  // Firelight: ±5px with gentle warm brightness breathing, no hue.
  ember: {
    lo: "0x7b", hi: "0x85", xSpeed: "0.02", ySpeed: "0.025", blur: 14,
    grade: "eq=brightness='0.02*sin(2*PI*t/1.5)':saturation=1.03:eval=frame",
  },
  // Magic/neon: ±4px, saturation pulse instead of hue drift.
  sparkle: {
    lo: "0x7c", hi: "0x84", xSpeed: "0.015", ySpeed: "0.012", blur: 16,
    grade: "eq=brightness='0.015*sin(2*PI*t/1.5)':saturation='1.02+0.03*sin(2*PI*t/1.5)':eval=frame",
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
    `[1:v]format=gray,gblur=sigma=${dial.blur}[xmap]`,
    `[2:v]format=gray,gblur=sigma=${dial.blur}[ymap]`,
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
