import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { List, AlertTriangle, Wrench } from 'lucide-react';
import { getDependencies } from './actions';
import toolboxPackages from '@/lib/toolbox-packages.json';
import { ToolboxCard } from './toolbox-card';
import { AddDependencyForm } from './add-dependency-form';

export default async function DependenciesPage() {
  const enabledDependencies = await getDependencies();

  return (
    <div className="space-y-8">
      <div className="flex items-center justify-between">
        <h1 className="text-3xl font-bold font-headline tracking-tight flex items-center gap-2">
          <Wrench className="w-8 h-8" />
          Manage Dependencies
        </h1>
      </div>

      <div className="grid gap-8 md:grid-cols-2 lg:grid-cols-3">
        <div className="lg:col-span-2 space-y-8">
            <ToolboxCard 
                toolboxPackages={toolboxPackages}
                enabledDependencies={enabledDependencies}
            />

            <AddDependencyForm />
        </div>

        <div className="lg:col-span-1 space-y-4">
          <Card className="sticky top-20">
            <CardHeader>
              <CardTitle className="font-headline flex items-center gap-2">
                <List className="w-5 h-5 text-primary" />
                Enabled Packages
              </CardTitle>
              <CardDescription>
                This is the current list of packages the AI can use in scripts.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {enabledDependencies.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {enabledDependencies.map(dep => (
                    <Badge key={dep} variant="secondary" className="font-mono">
                      {dep}
                    </Badge>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No extra dependencies are enabled.
                </p>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
