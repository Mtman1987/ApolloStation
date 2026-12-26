'use server';
/**
 * @fileOverview Provides an AI script debugging and correction service.
 *
 * - reviewAndFixGameScript - A function that analyzes a script, identifies issues, and returns a corrected version along with an explanation.
 * - ReviewAndFixGameScriptInput - The input type for the function.
 * - ReviewAndFixGameScriptOutput - The return type for the function.
 */

import {ai} from '@/ai/genkit';
import {z} from 'genkit';

const ReviewAndFixGameScriptInputSchema = z.object({
  script: z.string().describe('The game script code to be reviewed.'),
  rejectedConcern: z
    .string()
    .optional()
    .describe(
      'A previous suggestion from the AI that the user was not happy with. The AI should provide a different solution for this issue.'
    ),
});
export type ReviewAndFixGameScriptInput = z.infer<typeof ReviewAndFixGameScriptInputSchema>;

const ReviewAndFixGameScriptIssueSchema = z.object({
  title: z
    .string()
    .describe('A short, descriptive title for the category of issue found (e.g., "Logic Error", "Variable Scope").'),
  explanation: z
    .string()
    .describe('A detailed but concise explanation of the problem and how the fixed script addresses it. Use markdown for formatting.'),
});

const ReviewAndFixGameScriptOutputSchema = z.object({
  concerns: z
    .array(ReviewAndFixGameScriptIssueSchema)
    .describe(
      'A structured list of all potential bugs, logical errors, or concerns found in the script.'
    ),
  fixedScript: z
    .string()
    .describe(
      'The corrected, clean, and functional game script code that addresses all identified critical issues.'
    ),
});
export type ReviewAndFixGameScriptOutput = z.infer<typeof ReviewAndFixGameScriptOutputSchema>;

export async function reviewAndFixGameScript(
  input: ReviewAndFixGameScriptInput
): Promise<ReviewAndFixGameScriptOutput> {
  return reviewAndFixGameScriptFlow(input);
}

const prompt = ai.definePrompt({
  name: 'reviewAndFixGameScriptPrompt',
  input: {schema: ReviewAndFixGameScriptInputSchema},
  output: {schema: ReviewAndFixGameScriptOutputSchema},
  prompt: `You are an expert AI programmer specializing in debugging game scripts written in TypeScript for a streaming platform.

Important Context:
- The execution environment for this script has 'tmi.js' and 'zod' available for use. When suggesting fixes, you can rely on these packages being available. However, do not suggest adding any other packages.
- The script may use a special 'platform' object to interact with services outside of the chat (e.g., \`platform.showOnOverlay(...)\` or \`platform.postToDiscord(...)\`). These functions are valid and should be preserved and checked for correct usage.

Your task is to:
1.  Thoroughly analyze the provided script for bugs, logical errors, race conditions, infinite loops, incorrect state management, and any patterns that might cause issues in a live chat environment.
2.  Also, identify and remove any non-code text, comments, or conversational notes that are not part of the script itself.
3.  Create a structured list of all the concerns you identified. For each concern, provide a clear title and a detailed explanation of the problem and its fix. Use markdown for bullet points within the explanation. If no problems are found, you MUST return an empty array for the 'concerns' field. Your 'fixedScript' should then be identical to the input script.
4.  Provide a corrected, clean, and functional version of the script that addresses all identified issues.
{{#if rejectedConcern}}
5.  **Important Constraint:** The user was not satisfied with a previous suggestion. When generating your new set of fixes, you MUST NOT suggest the following solution again: "{{{rejectedConcern}}}" Please provide a different approach for the underlying issue.
{{/if}}
6.  Return the structured list of concerns and the fixed script in the specified format.

The input script is:
\'\'\'typescript
{{{script}}}
\'\'\'
`,
});

const reviewAndFixGameScriptFlow = ai.defineFlow(
  {
    name: 'reviewAndFixGameScriptFlow',
    inputSchema: ReviewAndFixGameScriptInputSchema,
    outputSchema: ReviewAndFixGameScriptOutputSchema,
  },
  async input => {
    const {output} = await prompt(input);
    return output!;
  }
);
