import fs from 'fs/promises';
import path from 'path';

export interface Game {
    id: string;
    slug: string;
    name: string;
    status: 'Active' | 'Draft';
    players: number;
    createdAt: string;
    coverImageId: string;
    assetIds: string[];
    description: string;
    prompt: string;
    script: string;
}

const dataFilePath = path.join(process.cwd(), 'src', 'lib', 'games.json');

export async function getGamesData(): Promise<Game[]> {
    try {
        const fileContent = await fs.readFile(dataFilePath, 'utf-8');
        const games = JSON.parse(fileContent);
        return games;
    } catch (error) {
        console.error("Failed to read games data:", error);
        return [];
    }
}

export async function saveGamesData(games: Game[]): Promise<void> {
    try {
        const fileContent = JSON.stringify(games, null, 2);
        await fs.writeFile(dataFilePath, fileContent, 'utf-8');
    } catch (error) {
        console.error("Failed to save games data:", error);
        throw new Error("Could not save games data.");
    }
}

export async function getGame(slug: string): Promise<Game | undefined> {
    const games = await getGamesData();
    return games.find(g => g.slug === slug);
}
