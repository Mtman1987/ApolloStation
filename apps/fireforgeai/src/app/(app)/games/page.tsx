import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { getGamesData } from '@/lib/game-utils';
import { PlaceHolderImages } from '@/lib/placeholder-images';
import { PlusCircle, Users } from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';
import { Badge } from '@/components/ui/badge';

export default async function GamesPage() {
  const gamesData = await getGamesData();

  return (
    <div className="space-y-8">
      <div className="flex items-center justify-between">
        <h1 className="text-3xl font-bold font-headline tracking-tight">
          Stream Games
        </h1>
        <Link href="/games/create">
          <Button>
            <PlusCircle className="mr-2 h-4 w-4" />
            Create Game
          </Button>
        </Link>
      </div>

      <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
        {gamesData.map(game => {
          const coverImage = PlaceHolderImages.find(img => img.id === game.coverImageId);
          return (
            <Card key={game.id} className="overflow-hidden flex flex-col">
              <CardHeader className="p-0">
                {coverImage && (
                  <div className="aspect-[3/2] relative">
                    <Image
                      src={coverImage.imageUrl}
                      alt={game.name}
                      fill
                      className="object-cover"
                      data-ai-hint={coverImage.imageHint}
                    />
                  </div>
                )}
                <div className="p-6 pb-2">
                  <CardTitle className="font-headline">{game.name}</CardTitle>
                </div>
              </CardHeader>
              <CardContent className="flex-grow">
                <div className='flex justify-between items-center'>
                    <Badge variant={game.status === 'Active' ? 'default' : 'secondary'}
                        className={game.status === 'Active' ? 'bg-green-500/20 text-green-400 border-green-500/40 hover:bg-green-500/30' : ''}
                    >
                        {game.status}
                    </Badge>
                  <div className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Users className="h-4 w-4" />
                    <span>{game.players.toLocaleString()} players</span>
                  </div>
                </div>
              </CardContent>
              <CardFooter>
                <Button asChild variant="outline" className="w-full">
                  <Link href={`/games/${game.slug}`}>Manage Game</Link>
                </Button>
              </CardFooter>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
