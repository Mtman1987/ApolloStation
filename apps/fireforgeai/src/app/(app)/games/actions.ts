'use server';

import { getGamesData, saveGamesData } from '@/lib/game-utils';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { fixGameScript } from '@/ai/flows/fix-game-script';

const CreateGameSchema = z.object({
  name: z.string().min(3, 'Name must be at least 3 characters.'),
  description: z.string().min(10, 'Description must be at least 10 characters.'),
  coverImageId: z.string().min(1, 'Please select a cover image.'),
  script: z.string().optional(),
});

export type CreateGameState = {
  errors?: {
    name?: string[];
    description?: string[];
    coverImageId?: string[];
    script?: string[];
    _form?: string;
  };
  success?: boolean;
};

function createSlug(name: string) {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, '') // remove special chars
      .trim()
      .replace(/[\s-]+/g, '-'); // replace spaces and hyphens with a single hyphen
}

export async function createGame(
  prevState: CreateGameState,
  formData: FormData
): Promise<CreateGameState> {
    const validatedFields = CreateGameSchema.safeParse({
        name: formData.get('name') || '',
        description: formData.get('description') || '',
        coverImageId: formData.get('coverImageId') || '',
        script: (formData.get('script') as string) || undefined,
    });

    if (!validatedFields.success) {
        return {
            errors: validatedFields.error.flatten().fieldErrors,
        };
    }
    
    let { name, description, coverImageId, script } = validatedFields.data;
    
    if (script && script.trim().length > 0) {
        try {
            const result = await fixGameScript({ script });
            script = result.fixedScript;
        } catch (e: any) {
            return {
                errors: { _form: `AI script correction failed: ${e.message}. Please check the script or try again.` }
            };
        }
    }

    try {
        const games = await getGamesData();
        const newSlug = createSlug(name);

        if(games.some(g => g.slug === newSlug)) {
            return {
                errors: {
                    name: ['A game with this name already exists, please choose another.'],
                }
            }
        }

        const newGame = {
            id: `game-${games.length + 1 + Math.floor(Math.random() * 100)}`,
            slug: newSlug,
            name: name,
            status: 'Draft' as const,
            players: 0,
            createdAt: new Date().toISOString().split('T')[0],
            coverImageId: coverImageId,
            assetIds: [],
            description: description,
            prompt: '',
            script: script || '',
        };

        const updatedGames = [...games, newGame];
        await saveGamesData(updatedGames);

    } catch (e: any) {
        return { errors: { _form: `Failed to save game: ${e.message}` } };
    }

    revalidatePath('/games');
    redirect('/games');
}
