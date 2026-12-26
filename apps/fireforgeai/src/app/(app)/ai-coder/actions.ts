'use server';

import { assistWithGameCode } from '@/ai/flows/assist-with-game-code';
import { z } from 'zod';

const CodeGenSchema = z.object({
  gameDescription: z.string().min(10, 'Please provide a more detailed game description.'),
  interactionDescription: z.string().min(10, 'Please describe the interaction in more detail.'),
  programmingLanguage: z.string(),
});

export type CodeGenState = {
  codeSuggestion?: string;
  explanation?: string;
  error?: string;
};

export async function handleAssistWithCode(
  prevState: CodeGenState,
  formData: FormData
): Promise<CodeGenState> {
  const validatedFields = CodeGenSchema.safeParse({
    gameDescription: formData.get('gameDescription'),
    interactionDescription: formData.get('interactionDescription'),
    programmingLanguage: formData.get('programmingLanguage'),
  });

  if (!validatedFields.success) {
    return {
      error: validatedFields.error.flatten().fieldErrors.interactionDescription?.[0] || 'Invalid input.',
    };
  }

  try {
    const result = await assistWithGameCode(validatedFields.data);
    return result;
  } catch (e) {
    const error = e instanceof Error ? e.message : 'An unknown error occurred.';
    return {
      error: `Failed to generate code: ${error}`,
    };
  }
}
