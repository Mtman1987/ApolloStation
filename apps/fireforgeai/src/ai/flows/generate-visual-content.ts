'use server';

/**
 * @fileOverview AI flow for generating visual content for stream games.
 *
 * - generateVisualContent - A function to generate images or videos based on a text prompt.
 * - GenerateVisualContentInput - The input type for the generateVisualContent function.
 * - GenerateVisualContentOutput - The return type for the generateVisualContent function.
 */

import {ai} from '@/ai/genkit';
import {z} from 'genkit';

const GenerateVisualContentInputSchema = z.object({
  prompt: z.string().describe('A text prompt describing the desired visual content (image or video).'),
  type: z.enum(['image', 'video']).describe('The type of visual content to generate.'),
  imageResolution: z.enum(['1024x1024', '1920x1080']).optional().describe('The resolution of the image to generate. Only applicable when type is image.'),
  videoDurationSeconds: z.number().optional().describe('The duration of the video to generate in seconds. Only applicable when type is video.'),
  outputFormat: z.enum(['default', 'gif']).optional().describe('Optional desired output format, e.g., for Discord.'),
});

export type GenerateVisualContentInput = z.infer<typeof GenerateVisualContentInputSchema>;

const GenerateVisualContentOutputSchema = z.object({
  mediaUrl: z.string().describe('The URL of the generated visual content (image or video).'),
});

export type GenerateVisualContentOutput = z.infer<typeof GenerateVisualContentOutputSchema>;

export async function generateVisualContent(input: GenerateVisualContentInput): Promise<GenerateVisualContentOutput> {
  return generateVisualContentFlow(input);
}

const generateVisualContentFlow = ai.defineFlow(
  {
    name: 'generateVisualContentFlow',
    inputSchema: GenerateVisualContentInputSchema,
    outputSchema: GenerateVisualContentOutputSchema,
  },
  async input => {
    if (input.type === 'image') {
      const {media} = await ai.generate({
        model: 'googleai/imagen-4.0-fast-generate-001',
        prompt: input.prompt,
      });

      if (!media) {
        throw new Error('No image was generated.');
      }

      return {mediaUrl: media.url};
    } else if (input.type === 'video') {
      if (input.outputFormat === 'gif') {
        throw new Error('Video-to-GIF conversion is a planned feature and is not yet implemented. Please select the MP4 format for now.');
      }

      let { operation } = await ai.generate({
        model: ai.model('veo-2.0-generate-001'),
        prompt: input.prompt,
        config: {
          durationSeconds: input.videoDurationSeconds ?? 5,
          aspectRatio: '16:9',
        },
      });

      if (!operation) {
        throw new Error('Expected the model to return an operation');
      }

      // Wait until the operation completes. Note that this may take some time, maybe even up to a minute. Design the UI accordingly.
      while (!operation.done) {
        operation = await ai.checkOperation(operation);
        // Sleep for 5 seconds before checking again.
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }

      if (operation.error) {
        throw new Error('failed to generate video: ' + operation.error.message);
      }

      const video = operation.output?.message?.content.find((p) => !!p.media);
      if (!video || !video.media?.url) {
        throw new Error('Failed to find the generated video URL');
      }
      
      const videoDownloadResponse = await fetch(
        `${video.media.url}&key=${process.env.GEMINI_API_KEY}`
      );

      if (!videoDownloadResponse.ok) {
        throw new Error(`Failed to download video: ${videoDownloadResponse.statusText}`);
      }
      
      const videoBuffer = await videoDownloadResponse.arrayBuffer();
      const videoBase64 = Buffer.from(videoBuffer).toString('base64');
      const contentType = video.media.contentType || 'video/mp4';

      return {mediaUrl: `data:${contentType};base64,${videoBase64}`};
    } else {
      throw new Error(`Unsupported visual content type: ${input.type}`);
    }
  }
);
