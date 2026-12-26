'use server';
/**
 * @fileOverview Simulates a game bot's response based on a script and chat history.
 *
 * - simulateBotResponse - A function that determines the bot's reply.
 * - SimulateBotResponseInput - The input type for the function.
 * - SimulateBotResponseOutput - The return type for the function.
 */

import {ai} from '@/ai/genkit';
import {z} from 'genkit';

const ChatMessageSchema = z.object({
  user: z.string().describe('The username of the chatter.'),
  message: z.string().describe('The content of the chat message.'),
  isBot: z.boolean().optional().describe('Whether the message is from the bot.'),
});

const SimulateBotResponseInputSchema = z.object({
  gameScript: z.string().describe('The TypeScript/JavaScript code that defines the game logic.'),
  chatHistory: z.array(ChatMessageSchema).describe('The recent history of the chat conversation.'),
  userMessage: z.string().describe('The new message from a user that the bot should react to.'),
  userName: z.string().describe('The name of the user who sent the message.'),
  channel: z.string().describe('The name of the chat channel.'),
});
export type SimulateBotResponseInput = z.infer<typeof SimulateBotResponseInputSchema>;

const SimulateBotResponseOutputSchema = z.object({
  botResponse: z.string().optional().describe("The message the bot should send to the chat in response. If the bot should say multiple things, join them with a newline character (\\n). If the bot should not respond, this can be empty."),
});
export type SimulateBotResponseOutput = z.infer<typeof SimulateBotResponseOutputSchema>;

export async function simulateBotResponse(input: SimulateBotResponseInput): Promise<SimulateBotResponseOutput> {
  return simulateBotResponseFlow(input);
}

const prompt = ai.definePrompt({
  name: 'simulateBotResponsePrompt',
  input: {schema: SimulateBotResponseInputSchema},
  output: {schema: SimulateBotResponseOutputSchema},
  prompt: `You are a simulator for the StreamVerse Game Engine. Your task is to analyze a game script and a user's chat message and predict the outcome.

### StreamVerse Game Engine Specification:

1.  **Event Handlers:** The script's logic is in exported functions like \`onChatMessage\`. You will focus **only** on the \`onChatMessage\` handler for this simulation.
2.  **Execution Flow:** You will act as if the platform is calling \`onChatMessage(user, message)\` with the new user's message.
3.  **Chat Responses:** If \`onChatMessage\` returns an object like \`{ say: "Hello" }\`, the value of the \`say\` property is the bot's chat response.
4.  **Platform Actions:** If the script calls a function on the \`platform\` object (e.g., \`platform.showOnOverlay(...)\`), you must simulate this by outputting a message in the format \`[BOT ACTION: A description of the action taken.]\`.

### Your Task:

Analyze the provided Game Script and the new User Message. Determine what the script's \`onChatMessage\` handler would do.

- If it returns a chat response (e.g., \`{ say: "..." }\`), your output should be that message.
- If it calls a platform function, your output should be the corresponding \`[BOT ACTION: ...]\` message.
- If it does both, combine them with a newline.
- If the script does nothing in response to the message, you MUST return an empty or undefined 'botResponse'.
- Do not add any extra commentary.

---
**Game Script:**
\'\'\'typescript
{{{gameScript}}}
\'\'\'
---
**New User Message from {{userName}}:**
{{{userMessage}}}
---

Based on the script and this new message, what is the exact simulated response?
`,
});

const simulateBotResponseFlow = ai.defineFlow(
  {
    name: 'simulateBotResponseFlow',
    inputSchema: SimulateBotResponseInputSchema,
    outputSchema: SimulateBotResponseOutputSchema,
  },
  async input => {
    const {output} = await prompt(input);
    return output!;
  }
);
