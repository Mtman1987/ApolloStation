'use client';

import { useActionState, useEffect } from 'react';
import { useFormStatus } from 'react-dom';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { PlaceHolderImages } from '@/lib/placeholder-images';
import { createGame } from '../actions';
import { useToast } from '@/hooks/use-toast';
import { Loader2, PlusCircle } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending} className="w-full">
      {pending ? (
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
      ) : (
        <PlusCircle className="mr-2 h-4 w-4" />
      )}
      Create Game
    </Button>
  );
}

export default function CreateGamePage() {
  const initialState = {};
  const [state, dispatch] = useActionState(createGame, initialState);
  const { toast } = useToast();

  useEffect(() => {
    if (state?.errors?._form) {
      toast({
        variant: 'destructive',
        title: 'Error Creating Game',
        description: state.errors._form,
      });
    }
  }, [state, toast]);

  return (
    <div className="space-y-8">
      <h1 className="text-3xl font-bold font-headline tracking-tight">Create New Game</h1>
      
      <form action={dispatch}>
        <div className="grid gap-8 lg:grid-cols-3">
          <div className="lg:col-span-2 space-y-8">
            <Card>
              <CardHeader>
                <CardTitle className="font-headline">Game Details</CardTitle>
                <CardDescription>
                  Fill in the basic information for your new stream game.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="name">Game Name</Label>
                  <Input id="name" name="name" placeholder="e.g., Cosmic Quiz" required />
                   {state?.errors?.name && <p className="text-sm text-destructive">{state.errors.name[0]}</p>}
                </div>
                <div className="space-y-2">
                  <Label htmlFor="description">Description</Label>
                  <Textarea
                    id="description"
                    name="description"
                    placeholder="Briefly describe your game to the players."
                    rows={4}
                    required
                  />
                  {state?.errors?.description && <p className="text-sm text-destructive">{state.errors.description[0]}</p>}
                </div>
                 <div className="space-y-2">
                  <Label htmlFor="coverImageId">Cover Image</Label>
                  <Select name="coverImageId" required>
                    <SelectTrigger id="coverImageId">
                      <SelectValue placeholder="Select a cover image" />
                    </SelectTrigger>
                    <SelectContent>
                      {PlaceHolderImages.filter(img => img.id.includes('game-cover')).map(image => (
                         <SelectItem key={image.id} value={image.id}>{image.description}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {state?.errors?.coverImageId && <p className="text-sm text-destructive">{state.errors.coverImageId[0]}</p>}
                </div>
              </CardContent>
            </Card>
             <Card>
                <CardHeader>
                    <CardTitle className="font-headline">Game Script</CardTitle>
                    <CardDescription>
                        Paste the code for your game here. You can generate this using the <strong>AI Coder</strong> page.
                    </CardDescription>
                </CardHeader>
                <CardContent>
                     <Textarea
                        id="script"
                        name="script"
                        placeholder="// Your game logic in TypeScript/JavaScript goes here..."
                        rows={15}
                        className="font-code text-xs"
                    />
                </CardContent>
            </Card>
          </div>

          <div className="lg:col-span-1 space-y-4">
             <Card className="sticky top-20">
                <CardHeader>
                    <CardTitle className="font-headline">Ready to Go?</CardTitle>
                </CardHeader>
                <CardContent>
                    <p className="text-sm text-muted-foreground mb-4">
                        Once you create the game, it will appear on your "Stream Games" page where you can manage it further.
                    </p>
                    <SubmitButton />
                    {state?.errors?._form && 
                        <Alert variant="destructive" className="mt-4">
                            <AlertTitle>Error</AlertTitle>
                            <AlertDescription>{state.errors._form}</AlertDescription>
                        </Alert>
                    }
                </CardContent>
            </Card>
          </div>
        </div>
      </form>
    </div>
  );
}
