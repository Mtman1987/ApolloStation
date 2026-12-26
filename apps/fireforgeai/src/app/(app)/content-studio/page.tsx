'use client';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useToast } from '@/hooks/use-toast';
import { Film, ImageIcon, Info, Loader2, Sparkles, Wand2 } from 'lucide-react';
import Image from 'next/image';
import { useEffect, useActionState, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { handleGenerateContent, handleGenerateVisualPrompt } from './actions';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';

function ContentSubmitButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending} className="w-full">
      {pending ? (
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
      ) : (
        <Wand2 className="mr-2 h-4 w-4" />
      )}
      Generate Content
    </Button>
  );
}

function PromptSubmitButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending}>
      {pending ? (
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
      ) : (
        <Sparkles className="mr-2 h-4 w-4" />
      )}
      Generate Prompt
    </Button>
  );
}

export default function ContentStudioPage() {
  const [contentState, contentDispatch] = useActionState(handleGenerateContent, {});
  const [promptState, promptDispatch] = useActionState(handleGenerateVisualPrompt, {});
  const [prompt, setPrompt] = useState('An epic cinematic intro for a fantasy RPG stream');
  const [contentType, setContentType] = useState('image');
  const { toast } = useToast();

  useEffect(() => {
    if (contentState?.error) {
      toast({ variant: 'destructive', title: 'Error', description: contentState.error });
    }
  }, [contentState, toast]);

  useEffect(() => {
    if (promptState?.error) {
      toast({ variant: 'destructive', title: 'Error', description: promptState.error });
    }
    if (promptState?.detailedPrompt) {
        setPrompt(promptState.detailedPrompt);
        toast({ title: 'Prompt Generated!', description: 'Your new prompt has been populated below.' });
    }
  }, [promptState, toast]);

  const { pending } = useFormStatus();

  return (
    <div className="space-y-8">
      <h1 className="text-3xl font-bold font-headline tracking-tight">Content Studio</h1>

      <div className="grid gap-8 md:grid-cols-2">
        <div className="space-y-8">
          <Card>
            <CardHeader>
              <CardTitle className="font-headline flex items-center gap-2">
                <Sparkles className="w-6 h-6 text-primary" />
                1. Prompt Assistant
              </CardTitle>
              <CardDescription>
                Don&apos;t know what to write? Describe what you want, and the AI will create a detailed prompt for you.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form action={promptDispatch} className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="assetType">Asset Type</Label>
                  <Select name="assetType" defaultValue="character_sprite">
                    <SelectTrigger id="assetType">
                      <SelectValue placeholder="Select asset type" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="character_sprite">Character Sprite</SelectItem>
                      <SelectItem value="game_map">Game Map</SelectItem>
                      <SelectItem value="background_art">Background Art</SelectItem>
                      <SelectItem value="item_icon">Item/Icon</SelectItem>
                      <SelectItem value="other">Other</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="description">Simple Description</Label>
                  <Textarea
                    id="description"
                    name="description"
                    placeholder="e.g., a pixel art knight with a glowing sword"
                    rows={3}
                    required
                  />
                </div>
                <PromptSubmitButton />
              </form>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="font-headline flex items-center gap-2">
                <Wand2 className="w-6 h-6 text-primary" />
                2. Asset Generation
              </CardTitle>
              <CardDescription>
                Use your crafted prompt to generate an image or video.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form action={contentDispatch} className="space-y-6">
                <div className="space-y-2">
                  <Label htmlFor="prompt">Prompt</Label>
                  <Textarea
                    id="prompt"
                    name="prompt"
                    placeholder="e.g., An epic cinematic intro for a fantasy RPG stream"
                    rows={5}
                    required
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                  />
                </div>
                <div className="space-y-3">
                  <Label>Content Type</Label>
                  <RadioGroup defaultValue="image" name="type" className="flex gap-4" onValueChange={setContentType}>
                    <Label
                      htmlFor="type-image"
                      className="flex flex-col items-center justify-between rounded-md border-2 border-muted bg-popover p-4 hover:bg-accent hover:text-accent-foreground peer-data-[state=checked]:border-primary [&:has([data-state=checked])]:border-primary"
                    >
                      <RadioGroupItem value="image" id="type-image" className="sr-only" />
                      <ImageIcon className="mb-3 h-6 w-6" />
                      Image
                    </Label>
                    <Label
                      htmlFor="type-video"
                      className="flex flex-col items-center justify-between rounded-md border-2 border-muted bg-popover p-4 hover:bg-accent hover:text-accent-foreground peer-data-[state=checked]:border-primary [&:has([data-state=checked])]:border-primary"
                    >
                      <RadioGroupItem value="video" id="type-video" className="sr-only" />
                      <Film className="mb-3 h-6 w-6" />
                      Video
                    </Label>
                  </RadioGroup>
                </div>
                
                {contentType === 'video' && (
                    <div className="space-y-3">
                        <Label>Output Format</Label>
                        <RadioGroup defaultValue="default" name="outputFormat" className="flex gap-4">
                            <Label
                            htmlFor="format-mp4"
                            className="flex flex-col items-center justify-between rounded-md border-2 border-muted bg-popover p-4 hover:bg-accent hover:text-accent-foreground peer-data-[state=checked]:border-primary [&:has([data-state=checked])]:border-primary"
                            >
                            <RadioGroupItem value="default" id="format-mp4" className="sr-only" />
                            <Film className="mb-3 h-6 w-6" />
                            MP4
                            </Label>
                             <Label
                            htmlFor="format-gif"
                            className="flex flex-col items-center justify-between rounded-md border-2 border-muted bg-popover p-4 hover:bg-accent hover:text-accent-foreground peer-data-[state=checked]:border-primary [&:has([data-state=checked])]:border-primary"
                            >
                            <RadioGroupItem value="gif" id="format-gif" className="sr-only" />
                            <Film className="mb-3 h-6 w-6" />
                            GIF
                            </Label>
                        </RadioGroup>
                        <p className="text-xs text-muted-foreground">Select GIF for animated assets on platforms like Discord.</p>
                    </div>
                )}

                <ContentSubmitButton />
              </form>
            </CardContent>
          </Card>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="font-headline">Generated Content</CardTitle>
            <CardDescription>
              Your generated image or video will appear here. Video generation may take a few minutes.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex items-center justify-center min-h-[400px] sticky top-20">
            {pending ? (
              <div className="flex flex-col items-center gap-4 text-muted-foreground">
                <Loader2 className="h-12 w-12 animate-spin text-primary" />
                <span>Generating... Please wait.</span>
              </div>
            ) : contentState?.mediaUrl ? (
                contentState.mediaUrl.startsWith('data:video') ? (
                <video src={contentState.mediaUrl} controls autoPlay muted loop className="w-full rounded-lg" />
              ) : (
                <Image
                  src={contentState.mediaUrl}
                  alt="Generated content"
                  width={512}
                  height={512}
                  className="rounded-lg object-contain"
                />
              )
            ) : (
              <div className="text-center text-muted-foreground">
                Your generated content will be displayed here.
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
