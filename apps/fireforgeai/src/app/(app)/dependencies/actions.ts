'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import fs from 'fs/promises';
import path from 'path';

const depsFilePath = path.join(process.cwd(), 'src', 'lib', 'dependencies.json');
const pkgJsonPath = path.join(process.cwd(), 'package.json');

// --- SHARED FUNCTIONS ---

export async function getDependencies(): Promise<string[]> {
  try {
    const fileContent = await fs.readFile(depsFilePath, 'utf-8');
    const data = JSON.parse(fileContent);
    return data.dependencies || [];
  } catch (error) {
    // If the file doesn't exist or is invalid, return an empty array
    return [];
  }
}

async function writeDependencies(dependencies: string[]): Promise<void> {
    const data = { dependencies };
    await fs.writeFile(depsFilePath, JSON.stringify(data, null, 2), 'utf-8');
}

async function readPackageJson(): Promise<any> {
    const fileContent = await fs.readFile(pkgJsonPath, 'utf-8');
    return JSON.parse(fileContent);
}

async function writePackageJson(data: any): Promise<void> {
    const sortedDeps = Object.keys(data.dependencies).sort().reduce(
      (obj: Record<string, string>, key: string) => { 
        obj[key] = data.dependencies[key]; 
        return obj;
      }, 
      {}
    );
    data.dependencies = sortedDeps;
    await fs.writeFile(pkgJsonPath, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}


// --- POWER USER: ADD CUSTOM DEPENDENCY ---

const AddDependencySchema = z.object({
  name: z.string().min(1, 'Package name cannot be empty.').regex(/^[a-z0-9-@/.]+$/, 'Invalid package name.'),
});

export type FormState = {
  success?: boolean;
  error?: string;
  dependencyName?: string;
};

export async function addDependency(
  prevState: FormState,
  formData: FormData
): Promise<FormState> {
  const validatedFields = AddDependencySchema.safeParse({
    name: formData.get('name'),
  });

  if (!validatedFields.success) {
    return {
      error: validatedFields.error.flatten().fieldErrors.name?.[0],
    };
  }

  const { name } = validatedFields.data;

  try {
    const currentDeps = await getDependencies();
    if (currentDeps.includes(name)) {
      return { error: `Dependency "${name}" is already in the list.` };
    }

    const pkgJsonData = await readPackageJson();
    pkgJsonData.dependencies[name] = 'latest';
    
    await writePackageJson(pkgJsonData);
    await writeDependencies([...currentDeps, name]);

    revalidatePath('/dependencies');
    return { success: true, dependencyName: name };
  } catch (e: any) {
    return { error: `Failed to add dependency: ${e.message}` };
  }
}

// --- TOOLBOX ACTIONS ---

const ToolboxSchema = z.object({
  packageName: z.string(),
  isEnabled: z.string(), // Form data sends strings 'true' or 'false'
});

export type ToolboxState = {
  success?: boolean;
  error?: string;
  packageName?: string;
  isAdding?: boolean;
};

export async function toggleToolboxDependency(
  prevState: ToolboxState,
  formData: FormData
): Promise<ToolboxState> {
    const validatedFields = ToolboxSchema.safeParse({
        packageName: formData.get('packageName'),
        isEnabled: formData.get('isEnabled'),
    });

    if (!validatedFields.success) {
        return { error: 'Invalid input.' };
    }

    const { packageName } = validatedFields.data;
    const isAdding = validatedFields.data.isEnabled === 'true';

    try {
        let currentDeps = await getDependencies();
        const pkgJsonData = await readPackageJson();
        
        if (isAdding) {
            if (!currentDeps.includes(packageName)) {
                currentDeps.push(packageName);
            }
            if (!pkgJsonData.dependencies[packageName]) {
                pkgJsonData.dependencies[packageName] = "latest";
            }
        } else {
            currentDeps = currentDeps.filter(d => d !== packageName);
            delete pkgJsonData.dependencies[packageName];
        }

        await writeDependencies(currentDeps);
        await writePackageJson(pkgJsonData);

        revalidatePath('/dependencies');
        return { success: true, packageName, isAdding };

    } catch (e: any) {
        return { error: `Failed to update dependency: ${e.message}` };
    }
}
