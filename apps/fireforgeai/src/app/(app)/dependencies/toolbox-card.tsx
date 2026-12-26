'use client';

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { useToast } from '@/hooks/use-toast';
import { Package, Cog, Loader2 } from 'lucide-react';
import { useActionState, useEffect, useRef } from 'react';
import { useFormStatus } from 'react-dom';
import { toggleToolboxDependency, type ToolboxState } from './actions';

interface ToolboxCardProps {
    toolboxPackages: { name: string; description: string }[];
    enabledDependencies: string[];
}

function ToolboxSwitch({ packageName, isEnabled }: { packageName: string, isEnabled: boolean }) {
    const initialState: ToolboxState = {};
    const [state, dispatch] = useActionState(toggleToolboxDependency, initialState);
    const { pending } = useFormStatus();
    const { toast } = useToast();
    const formRef = useRef<HTMLFormElement>(null);

    useEffect(() => {
        if (state?.success) {
            toast({
                title: `Package ${state.isAdding ? 'Enabled' : 'Disabled'}`,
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
        <form ref={formRef} action={dispatch} className="flex items-center">
             <input type="hidden" name="packageName" value={packageName} />
             <input type="hidden" name="isEnabled" value={String(!isEnabled)} />
            {pending ? (
                <Loader2 className="h-5 w-5 animate-spin" />
            ) : (
                <Switch
                    checked={isEnabled}
                    onCheckedChange={() => formRef.current?.requestSubmit()}
                    aria-label={`Toggle ${packageName}`}
                />
            )}
        </form>
    );
}

export function ToolboxCard({ toolboxPackages, enabledDependencies }: ToolboxCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="font-headline flex items-center gap-2">
            <Package className="w-6 h-6 text-primary"/>
            Dependency Toolbox
        </CardTitle>
        <CardDescription>
          Enable or disable pre-approved packages for the AI to use. After any
          change, you must manually restart your server and run `npm install`.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {toolboxPackages.map(pkg => {
          const isEnabled = enabledDependencies.includes(pkg.name);
          return (
            <div
              key={pkg.name}
              className="flex items-center justify-between rounded-lg border p-4"
            >
              <div className="flex-1 pr-4">
                <p className="font-semibold font-mono text-sm">{pkg.name}</p>
                <p className="text-sm text-muted-foreground">
                  {pkg.description}
                </p>
              </div>
              <ToolboxSwitch packageName={pkg.name} isEnabled={isEnabled} />
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
