'use server';

import { generateVisualContent } from '@/ai/flows/generate-visual-content';
import { generateVisualPrompt } from '@/ai/flows/generate-visual-prompt';
import { z } from 'zod';

const ContentGenSchema = z.object({
  prompt: z.string().min(10, 'Please provide a more detailed prompt.'),
  type: z.enum(['image', 'video']),
  outputFormat: z.enum(['default', 'gif']).optional(),
});

export type ContentGenState = {
  mediaUrl?: string;
  error?: string;
};

export async function handleGenerateContent(
  prevState: ContentGenState,
  formData: FormData
): Promise<ContentGenState> {
  const validatedFields = ContentGenSchema.safeParse({
    prompt: formData.get('prompt'),
    type: formData.get('type'),
    outputFormat: formData.get('outputFormat'),
  });

  if (!validatedFields.success) {
    return {
      error: validatedFields.error.flatten().fieldErrors.prompt?.[0] || 'Invalid input.',
    };
  }

  try {
    const result = await generateVisualContent({
      prompt: validatedFields.data.prompt,
      type: validatedFields.data.type,
      imageResolution: '1024x1024',
      outputFormat: validatedFields.data.outputFormat,
    });
    return result;
  } catch (e) {
    const error = e instanceof Error ? e.message : 'An unknown error occurred.';
    return {
      error: `Failed to generate content: ${error}`,
    };
  }
}


// Action for the new prompt assistant
const VisualPromptSchema = z.object({
    description: z.string().min(5, 'Please provide a more detailed description.'),
    assetType: z.enum(['character_sprite', 'game_map', 'background_art', 'item_icon', 'other']),
});

export type VisualPromptState = {
    detailedPrompt?: string;
    error?: string;
};

export async function handleGenerateVisualPrompt(
    prevState: VisualPromptState,
    formData: FormData
): Promise<VisualPromptState> {
    const validatedFields = VisualPromptSchema.safeParse({
        description: formData.get('description'),
        assetType: formData.get('assetType'),
    });

    if (!validatedFields.success) {
        return {
            error: validatedFields.error.flatten().fieldErrors.description?.[0] || 'Invalid input.',
        };
    }

    try {
        const result = await generateVisualPrompt(validatedFields.data);
        return result;
    } catch (e) {
        const error = e instanceof Error ? e.message : 'An unknown error occurred.';
        return {
            error: `Failed to generate prompt: ${error}`,
        };
    }
}
