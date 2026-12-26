import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { leaderboardData } from '@/lib/data';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import Image from 'next/image';

function RankBadge({ rank }: { rank: number }) {
  if (rank === 1) {
    return <Badge className="bg-yellow-500/80 text-yellow-950 hover:bg-yellow-500/90">1st</Badge>;
  }
  if (rank === 2) {
    return <Badge className="bg-slate-400/80 text-slate-950 hover:bg-slate-400/90">2nd</Badge>;
  }
  if (rank === 3) {
    return <Badge className="bg-orange-600/70 text-orange-950 hover:bg-orange-600/80">3rd</Badge>;
  }
  return <span>{rank}</span>;
}

export default function LeaderboardPage() {
  return (
    <div className="space-y-8">
      <h1 className="text-3xl font-bold font-headline tracking-tight">
        Leaderboard
      </h1>

      <Card>
        <CardHeader>
          <CardTitle>Top Players</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-[100px]">Rank</TableHead>
                <TableHead>Player</TableHead>
                <TableHead className="text-right">Points</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {leaderboardData.map(player => (
                <TableRow key={player.rank}>
                  <TableCell className="font-medium">
                    <RankBadge rank={player.rank} />
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <Avatar className="h-8 w-8">
                        <Image src={player.avatar} alt={player.player} width={32} height={32} data-ai-hint="avatar user"/>
                        <AvatarFallback>{player.player.substring(0, 2)}</AvatarFallback>
                      </Avatar>
                      <span className="font-medium">{player.player}</span>
                    </div>
                  </TableCell>
                  <TableCell className="text-right font-mono">
                    {player.points.toLocaleString()}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
