import { getGame } from '@/lib/game-utils';
import { notFound } from 'next/navigation';
import GameDetailsClientPage from './game-details-client';

export default async function GameDetailsPage({ params }: { params: { gameId: string } }) {
  // The 'gameId' from the URL is the slug
  const game = await getGame(params.gameId);

  if (!game) {
    notFound();
  }

  return <GameDetailsClientPage game={game} />;
}
