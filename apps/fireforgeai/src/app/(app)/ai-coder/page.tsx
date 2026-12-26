'use client';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { Loader2 } from 'lucide-react';
import { useFormStatus } from 'react-dom';
import { handleAssistWithCode } from './actions';
import { useActionState, useEffect } from 'react';
import { useToast } from '@/hooks/use-toast';
import { CodeBlock } from '@/components/code-block';

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending}>
      {pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
      Generate Code
    </Button>
  );
}

export default function AiCoderPage() {
  const initialState = {};
  const [state, dispatch] = useActionState(handleAssistWithCode, initialState);
  const { toast } = useToast();

  useEffect(() => {
    if (state?.error) {
      toast({
        variant: 'destructive',
        title: 'Error',
        description: state.error,
      });
    }
  }, [state, toast]);

  return (
    <div className="space-y-8">
      <h1 className="text-3xl font-bold font-headline tracking-tight">AI Coder</h1>

      <div className="grid gap-8 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="font-headline">Code Assistant</CardTitle>
            <CardDescription>
              Describe a game event or interaction, and our AI will suggest the code.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form action={dispatch} className="space-y-6">
              <div className="space-y-2">
                <Label htmlFor="gameDescription">Game Description</Label>
                <Textarea
                  id="gameDescription"
                  name="gameDescription"
                  placeholder="e.g., A quiz game where chat answers multiple-choice questions."
                  rows={3}
                  required
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="interactionDescription">Interaction Description</Label>
                <Textarea
                  id="interactionDescription"
                  name="interactionDescription"
                  placeholder="e.g., How to detect the most voted answer from chat messages like '!vote A'."
                  rows={5}
                  required
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="programmingLanguage">Programming Language</Label>
                <Select name="programmingLanguage" defaultValue="typescript">
                  <SelectTrigger id="programmingLanguage">
                    <SelectValue placeholder="Select language" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="typescript">TypeScript</SelectItem>
                    <SelectItem value="javascript">JavaScript</SelectItem>
                    <SelectItem value="python">Python</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <SubmitButton />
            </form>
          </CardContent>
        </Card>

        <div className="space-y-6">
          <Card className="flex-1">
            <CardHeader>
              <CardTitle className="font-headline">Code Suggestion</CardTitle>
            </CardHeader>
            <CardContent>
              {state?.codeSuggestion ? (
                <CodeBlock code={state.codeSuggestion} />
              ) : (
                <div className="text-center text-muted-foreground py-12">
                  Your generated code will appear here.
                </div>
              )}
            </CardContent>
          </Card>
          <Card className="flex-1">
            <CardHeader>
              <CardTitle className="font-headline">Explanation</CardTitle>
            </CardHeader>
            <CardContent>
              {state?.explanation ? (
                <div className="prose prose-sm prose-invert max-w-none text-muted-foreground">
                    <p>{state.explanation}</p>
                </div>
              ) : (
                <div className="text-center text-muted-foreground py-12">
                  The explanation for the code will appear here.
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
