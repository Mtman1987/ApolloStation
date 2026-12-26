'use server';
/**
 * @fileOverview Provides an AI coding assistant for stream game creators.
 *
 * - assistWithGameCode - A function that suggests code snippets and solutions for game events and interactions.
 * - AssistWithGameCodeInput - The input type for the assistWithGameCode function.
 * - AssistWithGameCodeOutput - The return type for the assistWithGameCode function.
 */

import {ai} from '@/ai/genkit';
import {z} from 'genkit';

const AssistWithGameCodeInputSchema = z.object({
  gameDescription: z
    .string()
    .describe('The description of the stream game, including its mechanics and goals.'),
  interactionDescription: z
    .string()
    .describe('A description of the specific game event or interaction the user wants to implement.'),
  programmingLanguage: z
    .string()
    .default('typescript')
    .describe('The programming language for the suggested code.'),
});
export type AssistWithGameCodeInput = z.infer<typeof AssistWithGameCodeInputSchema>;

const AssistWithGameCodeOutputSchema = z.object({
  codeSuggestion: z
    .string()
    .describe('A code snippet or solution relevant to the described game event or interaction.'),
  explanation: z
    .string()
    .describe('An explanation of how the suggested code works and how to integrate it into the game.'),
});
export type AssistWithGameCodeOutput = z.infer<typeof AssistWithGameCodeOutputSchema>;

export async function assistWithGameCode(input: AssistWithGameCodeInput): Promise<AssistWithGameCodeOutput> {
  return assistWithGameCodeFlow(input);
}

const prompt = ai.definePrompt({
  name: 'assistWithGameCodePrompt',
  input: {schema: AssistWithGameCodeInputSchema},
  output: {schema: AssistWithGameCodeOutputSchema},
  prompt: `You are an AI coding assistant for stream game creators. Your goal is to provide code snippets and solutions that follow the StreamVerse Game Engine specification.

### StreamVerse Game Engine Specification:

**1. Event Handlers (Triggers):**
Your script must export one or more of the following asynchronous functions. The platform will call these functions when the corresponding event happens.
- \`export async function onChatMessage(user: any, message: string)\`: Called for every message in chat. \`user\` is an object with details like \`user.username\`.
- \`export async function onUserFollow(user: any)\`: Called when a new user follows the channel.
- \`export async function onGameStart()\`: Called once when the game is set to "Active". Good for setup and initial announcements.

**2. Responding to Chat (Action):**
To send a message to chat, an event handler must return an object with a \`say\` property.
Example: \`return { say: \`Welcome, \${user.username}!\` };\`

**3. Using Platform Services (Actions):**
For advanced actions, use the global \`platform\` object. This is the **only** way to interact with services like OBS or Discord.
Available functions:
- \`platform.showOnOverlay(options: { mediaUrl: string; duration?: number; })\`: Displays an image or video on the stream overlay.
- \`platform.postToDiscord(options: { message: string; embed?: any; })\`: Posts a message to a pre-configured Discord channel.

**4. Available Packages:**
The environment includes 'tmi.js' and 'zod'. Do not use or suggest any other packages.

### User Request:

**Game Description:** {{{gameDescription}}}
**Interaction Description:** {{{interactionDescription}}}
**Programming Language:** {{{programmingLanguage}}}

Please provide a code suggestion that correctly implements the requested interaction using the StreamVerse Game Engine specification, along with an explanation of how it works.
`,
});

const assistWithGameCodeFlow = ai.defineFlow(
  {
    name: 'assistWithGameCodeFlow',
    inputSchema: AssistWithGameCodeInputSchema,
    outputSchema: AssistWithGameCodeOutputSchema,
  },
  async input => {
    const {output} = await prompt(input);
    return output!;
  }
);
