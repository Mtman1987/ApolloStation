'use server';
/**
 * @fileOverview AI flow for assisting in the creation of detailed visual prompts for game assets.
 *
 * - generateVisualPrompt - A function to generate a detailed prompt from a simple description.
 * - GenerateVisualPromptInput - The input type for the generateVisualPrompt function.
 * - GenerateVisualPromptOutput - The return type for the generateVisualPrompt function.
 */

import {ai} from '@/ai/genkit';
import {z} from 'genkit';

const GenerateVisualPromptInputSchema = z.object({
  description: z.string().describe('A simple description of the game asset.'),
  assetType: z.enum(['character_sprite', 'game_map', 'background_art', 'item_icon', 'other']).describe('The type of game asset to be generated.'),
});
export type GenerateVisualPromptInput = z.infer<typeof GenerateVisualPromptInputSchema>;

const GenerateVisualPromptOutputSchema = z.object({
  detailedPrompt: z.string().describe('A detailed, expertly crafted prompt for a generative AI model.'),
});
export type GenerateVisualPromptOutput = z.infer<typeof GenerateVisualPromptOutputSchema>;

export async function generateVisualPrompt(input: GenerateVisualPromptInput): Promise<GenerateVisualPromptOutput> {
  return generateVisualPromptFlow(input);
}

const prompt = ai.definePrompt({
  name: 'generateVisualPromptPrompt',
  input: {schema: GenerateVisualPromptInputSchema},
  output: {schema: GenerateVisualPromptOutputSchema},
  prompt: `You are an expert prompt engineer for generative AI art models, specializing in creating assets for games.
A user will provide a simple description and an asset type. Your task is to expand this into a detailed, effective prompt that will produce high-quality visual content.

Consider the following aspects when crafting the prompt:
- **Style:** (e.g., pixel art, watercolor, photorealistic, cartoon, anime, low-poly 3D)
- **Perspective/View:** (e.g., top-down, isometric, side-scroller, first-person, portrait)
- **Composition & Framing:** (e.g., centered, rule of thirds, close-up, wide shot)
- **Lighting:** (e.g., cinematic lighting, soft light, neon glow, dark and moody)
- **Color Palette:** (e.g., vibrant, pastel, monochrome, dark and gritty)
- **Key Details:** Specific elements that should be included.
- **Negative Prompts:** (optional) What to avoid (e.g., text, ugly, blurry).

User's Asset Type: {{{assetType}}}
User's Description: {{{description}}}

Generate a single, detailed prompt string.
`,
});

const generateVisualPromptFlow = ai.defineFlow(
  {
    name: 'generateVisualPromptFlow',
    inputSchema: GenerateVisualPromptInputSchema,
    outputSchema: GenerateVisualPromptOutputSchema,
  },
  async input => {
    const {output} = await prompt(input);
    return output!;
  }
);
