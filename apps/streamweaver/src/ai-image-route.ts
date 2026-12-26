// Donor wire shape from scripts/quackverse-art-rebuild.mjs generateWithStreamWeaver:
// POST /api/ai/image {prompt,scope,tenantId,resolution,numImages,providerOverride,
//   providerParams:{negativePrompt,seed}} header x-mountainview-bridge: 1
// -> {data:{images:[url],persistedImageUrls:[url],provider}}
// Generate fn injected: wire to StreamWeaverImageGenerationService.image in
// image-worker/web host. Provider stays caller's override; no silent downgrade.
export interface AiImageRouteDeps {
  generate(input: Record<string, unknown>): Promise<{ resourceUrl?: string; resourceUrls?: string[]; provider: string }>;
}
export async function handleAiImageRoute(
  deps: AiImageRouteDeps,
  headers: Record<string, string | string[] | undefined>,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (headers["x-mountainview-bridge"] !== "1") return { status: 401, body: { error: "x-mountainview-bridge authorization failed" } };
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt || prompt.length > 8000) return { status: 400, body: { error: "prompt is required" } };
  if (body.scope !== undefined && body.scope !== "public") return { status: 400, body: { error: "scope must be public for this bridge" } };
  try {
    const result = await deps.generate(body);
    const images = [...(result.resourceUrls ?? []), ...(result.resourceUrl ? [result.resourceUrl] : [])].filter(Boolean);
    if (!images.length) return { status: 502, body: { error: "Image provider returned no image URL" } };
    return { status: 200, body: { data: { images, persistedImageUrls: images, provider: result.provider } } };
  } catch (error) {
    return { status: 502, body: { error: error instanceof Error ? error.message : "Image generation failed" } };
  }
}
