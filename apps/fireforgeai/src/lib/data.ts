
import {
  Users,
  Gamepad2,
  Gift,
  Trophy,
} from 'lucide-react';
import { PlaceHolderImages } from './placeholder-images';

export const dashboardStats = [
  {
    title: 'Active Players',
    value: '2,350',
    change: '+180.1% from last month',
    icon: Users,
  },
  {
    title: 'Games Played',
    value: '1,204',
    change: '+32.5% from last month',
    icon: Gamepad2,
  },
  {
    title: 'Points Awarded',
    value: '45,231',
    change: '+12.8% from last month',
    icon: Trophy,
  },
  {
    title: 'Rewards Claimed',
    value: '573',
    change: '+201 since last hour',
    icon: Gift,
  },
];

export const leaderboardData = [
  { rank: 1, player: 'StreamFan1', points: 10250, avatar: 'https://picsum.photos/seed/p1/40/40' },
  { rank: 2, player: 'ChatMaster', points: 9870, avatar: 'https://picsum.photos/seed/p2/40/40' },
  { rank: 3, player: 'EmojiQueen', points: 9500, avatar: 'https://picsum.photos/seed/p3/40/40' },
  { rank: 4, player: 'LurkLord', points: 8800, avatar: 'https://picsum.photos/seed/p4/40/40' },
  { rank: 5, player: 'HypeTrain', points: 8550, avatar: 'https://picsum.photos/seed/p5/40/40' },
  { rank: 6, player: 'CaptainClip', points: 7900, avatar: 'https://picsum.photos/seed/p6/40/40' },
  { rank: 7, player: 'NoobSlayer', points: 7500, avatar: 'https://picsum.photos/seed/p7/40/40' },
  { rank: 8, player: 'RaidBoss', points: 7210, avatar: 'https://picsum.photos/seed/p8/40/40' },
  { rank: 9, player: 'MemeGod', points: 6900, avatar: 'https://picsum.photos/seed/p9/40/40' },
  { rank: 10, player: 'FirstFollower', points: 6850, avatar: 'https://picsum.photos/seed/p10/40/40' },
];

export const rewardsData = [
  {
    id: 'reward-1',
    name: 'VIP Discord Role',
    cost: 5000,
    description: 'Get a special VIP role in our Discord server.',
    iconImageId: 'reward-icon-1',
  },
  {
    id: 'reward-2',
    name: 'Custom Emote Slot',
    cost: 10000,
    description: 'Submit your own custom emote to be added to the channel.',
    iconImageId: 'reward-icon-2',
  },
  {
    id: 'reward-3',
    name: 'On-Stream Shoutout',
    cost: 2500,
    description: 'Get a personal thank you and shoutout during the stream.',
    iconImageId: 'reward-icon-3',
  },
];
