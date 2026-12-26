'use client';

import { useActionState, useEffect, useRef } from 'react';
import { useFormStatus } from 'react-dom';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useToast } from '@/hooks/use-toast';
import { AlertTriangle, Loader2, PlusCircle, ServerCrash, Terminal } from 'lucide-react';
import { addDependency, type FormState } from './actions';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending}>
      {pending ? (
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
      ) : (
        <PlusCircle className="mr-2 h-4 w-4" />
      )}
      Add Dependency
    </Button>
  );
}

export function AddDependencyForm() {
  const initialState: FormState = {};
  const [state, dispatch] = useActionState(addDependency, initialState);
  const formRef = useRef<HTMLFormElement>(null);
  const { toast } = useToast();

  useEffect(() => {
    if (state?.success) {
      toast({
        title: 'Package Added to Configuration',
        description: (
          <div className="mt-2 w-[340px] rounded-md bg-slate-950 p-4 text-white">
            <p className="text-sm font-bold text-white mb-2">Manual Installation Required:</p>
            <code className="text-xs">
              1. Stop your server (Ctrl+C).<br />
              2. Run: npm install<br />
              3. Restart your server.
            </code>
          </div>
        ),
      });
      formRef.current?.reset();
    }
    if (state?.error) {
      toast({
        variant: 'destructive',
        title: 'Error',
        description: state.error,
      });
    }
  }, [state, toast]);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="font-headline">Advanced: Add Custom Dependency</CardTitle>
      </CardHeader>
      <CardContent>
        <Alert variant="destructive" className="mb-6">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>For Advanced Users: Read Before Proceeding</AlertTitle>
          <AlertDescription className="space-y-4 mt-2">
            <div>
              <h4 className="font-bold flex items-center gap-2"><Terminal /> Installation Steps</h4>
              <p>After adding a package, you must **manually** restart the server and install it.</p>
              <ol className="list-decimal list-inside pl-2 mt-1 text-xs">
                  <li>Stop the application server (Ctrl+C).</li>
                  <li>Run <code className="font-mono bg-muted text-muted-foreground p-1 rounded-sm">npm install</code> in your terminal.</li>
                  <li>Restart the server (e.g., <code className="font-mono bg-muted text-muted-foreground p-1 rounded-sm">npm run dev</code>).</li>
              </ol>
            </div>
            <div>
              <h4 className="font-bold flex items-center gap-2"><ServerCrash /> Recovery Plan</h4>
              <p>If the app fails to start after installation, you must manually edit the project files:</p>
               <ol className="list-decimal list-inside pl-2 mt-1 text-xs">
                  <li>Open <code className="font-mono bg-muted text-muted-foreground p-1 rounded-sm">package.json</code> and remove the broken package.</li>
                  <li>Open <code className="font-mono bg-muted text-muted-foreground p-1 rounded-sm">src/lib/dependencies.json</code> and remove its entry.</li>
                  <li>Run <code className="font-mono bg-muted text-muted-foreground p-1 rounded-sm">npm install</code> again to remove the package.</li>
                  <li>Restart the server.</li>
              </ol>
            </div>
          </AlertDescription>
        </Alert>

        <form ref={formRef} action={dispatch} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="name">NPM Package Name</Label>
            <Input
              id="name"
              name="name"
              placeholder="e.g., cowsay"
              required
              className="font-mono"
            />
          </div>
          <SubmitButton />
          {state?.error && (
            <p className="text-sm text-destructive">{state.error}</p>
          )}
        </form>
      </CardContent>
    </Card>
  );
}
