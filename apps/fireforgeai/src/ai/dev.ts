'use server';
import { config } from 'dotenv';
config();

import '@/ai/flows/generate-visual-content.ts';
import '@/ai/flows/assist-with-game-code.ts';
import '@/ai/flows/generate-visual-prompt.ts';
import '@/ai/flows/fix-game-script.ts';
import '@/ai/flows/simulate-bot-response.ts';
import '@/ai/flows/review-and-fix-game-script.ts';
