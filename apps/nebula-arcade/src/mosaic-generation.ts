import sharp from "sharp";
import { MOSAIC_COLORS, MOSAIC_HEIGHT, MOSAIC_WIDTH, type MosaicColorCode } from "./mosaic-core.js";
import type { MosaicGenerationResult, MosaicGenerator } from "./mosaic-runtime.js";

export type MosaicGeneratorOptions = {
  provider?: string;
  fallbackProviders?: string[];
  fetchImpl?: typeof fetch;
  /** Test hook: override the free-tier rate-limit retry wait. */
  retryDelayMs?: number;
  /** @deprecated Ignored: generation no longer routes through StreamWeaver. */
  serviceToken?: string;
  /** @deprecated Ignored: the dead Fly default is gone; see below. */
  streamWeaverUrl?: string;
};
export type StreamWeaverMosaicGeneratorOptions = MosaicGeneratorOptions;
const VERIFIED_FREE_IMAGE_PROVIDERS = new Set(["pollinations"]);
const POLLINATIONS_ORIGIN = "https://image.pollinations.ai";
const NEGATIVE_PROMPT = "unrelated subject, substituted subject, people, animals, collage, multiple main subjects, text, letters, numbers, UI, controls, grid labels, gradients, blur, watermark, logo";

function cleanTheme(theme: string): string {
  const subject = String(theme || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  if (subject.length < 2) throw new Error("Enter a subject for the Mosaic theme.");
  return subject;
}
function promptForTheme(theme: string): string {
  const subject = cleanTheme(theme);
  return [
    `PRIMARY SUBJECT — depict this exact subject clearly and literally: “${subject}”.`,
    "Make one finished collaborative pixel-art mosaic. The named subject must be the dominant, unmistakable subject and occupy most of the canvas.",
    "Do not reinterpret, replace, or omit the named subject. Do not introduce unrelated people, animals, characters, objects, or a collage.",
    "Portrait 4:5 composition, one centered subject, complete readable silhouette, generous dark background around the edges.",
    "Use only ten flat colors: red, blue, green, yellow, purple, orange, pink, white, black, and cyan.",
    "Large connected color regions, crisp hard edges, no gradients, no antialiasing, and no tiny isolated details.",
    "The artwork will be reduced to exactly 40 columns by 50 rows and split into four equal 20-by-25 work boards.",
    "ARTWORK ONLY. No grid lines, letters, numbers, captions, labels, frame, interface, logo, or watermark.",
  ].join(" ");
}
function hexRgb(hex: string): [number, number, number] {
  const value = hex.replace("#", "");
  return [Number.parseInt(value.slice(0, 2), 16), Number.parseInt(value.slice(2, 4), 16), Number.parseInt(value.slice(4, 6), 16)];
}
const RGB_PALETTE = Object.entries(MOSAIC_COLORS).map(([code, value]) => ({ code: code as MosaicColorCode, rgb: hexRgb(value.hex) }));
function nearestColor(red: number, green: number, blue: number): MosaicColorCode {
  let closest = RGB_PALETTE[0]!;
  let closestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of RGB_PALETTE) {
    const [r, g, b] = candidate.rgb;
    const distance = (red - r) ** 2 + (green - g) ** 2 + (blue - b) ** 2;
    if (distance < closestDistance) { closest = candidate; closestDistance = distance; }
  }
  return closest.code;
}
async function imageToTarget(bytes: Buffer): Promise<MosaicColorCode[]> {
  const { data, info } = await sharp(bytes).flatten({ background: "#111827" })
    .resize(MOSAIC_WIDTH, MOSAIC_HEIGHT, { fit: "cover", position: "centre", kernel: sharp.kernel.lanczos3 })
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.width !== MOSAIC_WIDTH || info.height !== MOSAIC_HEIGHT || info.channels < 3) throw new Error("Generated artwork could not be converted to a 40-by-50 Mosaic.");
  const target: MosaicColorCode[] = [];
  for (let index = 0; index < data.length; index += info.channels) target.push(nearestColor(data[index]!, data[index + 1]!, data[index + 2]!));
  if (target.length !== MOSAIC_WIDTH * MOSAIC_HEIGHT) throw new Error("Generated artwork did not produce exactly 2,000 cells.");
  return target;
}
function safeImageUrl(value: unknown): URL {
  const url = new URL(String(value || ""));
  const configuredHosts = String(process.env.MOSAIC_IMAGE_DOWNLOAD_HOSTS || "").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
  const allowedHosts = new Set(["image.pollinations.ai", ...configuredHosts]);
  if (url.protocol !== "https:" || url.username || url.password || !allowedHosts.has(url.hostname.toLowerCase())) throw new Error("Generated Mosaic image URL is outside the configured HTTPS download allowlist.");
  return url;
}

/**
 * Cosmic Mosaic artwork generation (Wave 2A, gap #6).
 *
 * Min-max: pollinations renders the image on their server (verified free,
 * no key); Node 2 only downsizes it to the 40x50 board with the existing
 * sharp pipeline. The old path POSTed <STREAMWEAVER_URL>/api/ai/image with
 * a dead Fly default (streamweaver-new.fly.dev), Apollo StreamWeaver does
 * not serve that path (404), and MOSAIC_STREAMWEAVER_SERVICE_TOKEN is
 * absent, so generation was silently off. There is no token gate and no
 * StreamWeaver hop for the free provider anymore.
 *
 * Free-tier rate limit is ~1 image / 45s per network (HTTP 402/429 with a
 * retry hint): wait once and retry, then surface the failure so the queue
 * records it for a later attempt instead of hammering the free tier.
 */
export function createMosaicGenerator(options: MosaicGeneratorOptions = {}): MosaicGenerator {
  const fetchImpl = options.fetchImpl ?? fetch;
  const configuredProvider = String(options.provider ?? process.env.MOSAIC_IMAGE_PROVIDER ?? "pollinations").trim().toLowerCase();
  const configuredFallbacks = options.fallbackProviders ?? String(process.env.MOSAIC_IMAGE_FALLBACK_PROVIDERS || "pollinations").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
  const providers = [configuredProvider, ...configuredFallbacks].filter((provider, index, all) => provider && all.indexOf(provider) === index);
  const disallowed = providers.filter((provider) => !VERIFIED_FREE_IMAGE_PROVIDERS.has(provider));
  if (disallowed.length) throw new Error(`Unverified or potentially paid Mosaic image providers are disabled: ${disallowed.join(", ")}. Configure a verified free provider.`);

  return async (theme: string, _context?: { tenantId: string; channel: string }): Promise<MosaicGenerationResult> => {
    const subject = cleanTheme(theme);
    const prompt = `${promptForTheme(subject)} Avoid: ${NEGATIVE_PROMPT}.`;
    const failures: string[] = [];
    for (const provider of providers) {
      try {
        const seed = Math.floor(Math.random() * 2_147_483_646) + 1;
        const imageUrl = safeImageUrl(
          `${POLLINATIONS_ORIGIN}/prompt/${encodeURIComponent(prompt)}?width=800&height=1000&seed=${seed}&nologo=true&enhance=false`,
        );
        let response = await fetchImpl(imageUrl, { signal: AbortSignal.timeout(90_000), headers: { accept: "image/*" } });
        if (response.status === 402 || response.status === 429) {
          const hint = await response.text().catch(() => "");
          const retrySeconds = Number(/Retry after (\d+)s/i.exec(hint)?.[1] ?? 45);
          const waitMs = options.retryDelayMs ?? Math.min(60, Math.max(1, retrySeconds)) * 1000;
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          response = await fetchImpl(imageUrl, { signal: AbortSignal.timeout(90_000), headers: { accept: "image/*" } });
        }
        if (!response.ok) throw new Error(`Free image provider returned HTTP ${response.status}.`);
        const contentType = String(response.headers.get("content-type") || "");
        if (contentType && !contentType.startsWith("image/")) throw new Error(`Free image provider returned ${contentType}, not an image.`);
        const bytes = Buffer.from(await response.arrayBuffer());
        if (!bytes.length || bytes.length > 20 * 1024 * 1024) throw new Error("Generated Mosaic image was empty or larger than 20 MB.");
        return { target: await imageToTarget(bytes), provider, sourceImageUrl: imageUrl.toString() };
      } catch (error) {
        failures.push(`${provider}: ${error instanceof Error ? error.message : "provider unavailable"}`);
      }
    }
    throw new Error(`Mosaic image generation failed: ${failures.join(" | ")}`);
  };
}

/** Back-compat name for existing callers; no longer StreamWeaver-backed. */
export const createStreamWeaverMosaicGenerator = createMosaicGenerator;
export const createPollinationsMosaicGenerator = createMosaicGenerator;
