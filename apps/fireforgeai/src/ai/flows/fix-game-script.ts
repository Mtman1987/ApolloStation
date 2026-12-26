'use server';
/**
 * @fileOverview Provides an AI script correction service.
 *
 * - fixGameScript - A function that takes a potentially broken script and returns a corrected version.
 * - FixGameScriptInput - The input type for the fixGameScript function.
 * - FixGameScriptOutput - The return type for the fixGameScript function.
 */

import {ai} from '@/ai/genkit';
import {z} from 'genkit';

const FixGameScriptInputSchema = z.object({
  script: z.string().describe('The game script code that might contain errors or conversational text.'),
});
export type FixGameScriptInput = z.infer<typeof FixGameScriptInputSchema>;

const FixGameScriptOutputSchema = z.object({
  fixedScript: z.string().describe('The corrected, clean, and functional game script code.'),
});
export type FixGameScriptOutput = z.infer<typeof FixGameScriptOutputSchema>;

export async function fixGameScript(input: FixGameScriptInput): Promise<FixGameScriptOutput> {
  return fixGameScriptFlow(input);
}

const prompt = ai.definePrompt({
  name: 'fixGameScriptPrompt',
  input: {schema: FixGameScriptInputSchema},
  output: {schema: FixGameScriptOutputSchema},
  prompt: `You are an expert AI programmer specializing in fixing game scripts written in TypeScript for a streaming platform.

The user will provide a script that may contain syntax errors, logic errors, copy-paste mistakes, or conversational text that is not part of the code.

Important Context:
- The execution environment for this script has 'tmi.js' and 'zod' available for use. When fixing scripts, you can rely on these packages being available. However, do not suggest adding any other packages.
- The script may use a special 'platform' object to interact with services outside of the chat (e.g., \`platform.showOnOverlay(...)\`). These functions are valid and should be preserved.

Your task is to:
1.  Analyze the provided script.
2.  Correct any syntax or logic errors to make it valid and runnable TypeScript.
3.  Remove any non-code text, comments, or conversational notes.
4.  Return ONLY the clean, functional script code. Do not add any new comments, explanations, or surrounding text in your output.

The input script is:
\'\'\'typescript
{{{script}}}
\'\'\'

Return the corrected script in the 'fixedScript' field.
`,
});

const fixGameScriptFlow = ai.defineFlow(
  {
    name: 'fixGameScriptFlow',
    inputSchema: FixGameScriptInputSchema,
    outputSchema: FixGameScriptOutputSchema,
  },
  async input => {
    const {output} = await prompt(input);
    return output!;
  }
);
