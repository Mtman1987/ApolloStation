'use server';

import { simulateBotResponse } from '@/ai/flows/simulate-bot-response';
import { reviewAndFixGameScript, type ReviewAndFixGameScriptOutput } from '@/ai/flows/review-and-fix-game-script';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { getGamesData, saveGamesData } from '@/lib/game-utils';

export type ChatMessage = {
  user: string;
  message: string;
  avatar?: string;
  isBot?: boolean;
};

export async function getBotResponse(
  script: string,
  history: ChatMessage[],
  user: string,
  newMessage: string
): Promise<string | undefined> {
  if (!script || !newMessage) {
    return;
  }

  const channelName = 'sim-channel';

  const historyForAI = history.map(m => ({ user: m.user, message: m.message, isBot: !!m.isBot }));

  try {
    const result = await simulateBotResponse({
      gameScript: script,
      chatHistory: historyForAI,
      userMessage: newMessage,
      userName: user,
      channel: channelName,
    });
    return result.botResponse;
  } catch (e) {
    console.error('AI simulation failed:', e);
    return 'Sorry, the bot simulation encountered an error.';
  }
}

export type ScriptReviewState = {
  concerns?: ReviewAndFixGameScriptOutput['concerns'];
  fixedScript?: string;
  error?: string;
};

const ScriptReviewSchema = z.object({
    script: z.string(),
    rejectedConcern: z.string().optional(),
});

export async function getScriptReview(
  prevState: ScriptReviewState,
  formData: FormData
): Promise<ScriptReviewState> {
  const validatedFields = ScriptReviewSchema.safeParse({
    script: formData.get('script') || '',
    rejectedConcern: (formData.get('rejectedConcern') as string) || undefined,
  });

  if (!validatedFields.success) {
      return { error: 'Invalid input for script review.' };
  }
  
  const { script, rejectedConcern } = validatedFields.data;

  if (!script) {
      return { error: 'Script is required.' };
  }

  try {
    const reviewResult = await reviewAndFixGameScript({ script, rejectedConcern });
    return { concerns: reviewResult.concerns, fixedScript: reviewResult.fixedScript };
  } catch (e) {
    const error = e instanceof Error ? e.message : 'An unknown error occurred.';
    return {
      error: `AI script review failed: ${error}`,
    };
  }
}

const ApplyFixSchema = z.object({
    fixedScript: z.string(),
    gameSlug: z.string(),
});

export type ApplyFixState = {
    success?: boolean;
    error?: string;
};

export async function applyScriptFix(
    formData: FormData
): Promise<ApplyFixState> {
    const validatedFields = ApplyFixSchema.safeParse({
        fixedScript: formData.get('fixedScript'),
        gameSlug: formData.get('gameSlug'),
    });

    if (!validatedFields.success) {
        return { error: 'Invalid input for applying fix.' };
    }

    const { fixedScript, gameSlug } = validatedFields.data;

    try {
        const games = await getGamesData();
        const gameIndex = games.findIndex(g => g.slug === gameSlug);

        if (gameIndex === -1) {
            return { error: `Could not find game with slug "${gameSlug}" to update.` };
        }

        games[gameIndex].script = fixedScript;
        
        await saveGamesData(games);

        revalidatePath(`/games/${gameSlug}`);
        revalidatePath(`/games`);
        
        return { success: true };

    } catch (e) {
        const error = e instanceof Error ? e.message : 'An unknown error occurred.';
        return { error: `Failed to apply script fix: ${error}` };
    }
}
