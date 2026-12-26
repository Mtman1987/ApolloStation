'use client';

import {
  Sidebar,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuItem,
  SidebarMenuButton,
  SidebarFooter,
} from '@/components/ui/sidebar';
import {
  Bot,
  Code2,
  Gamepad2,
  Gift,
  Image as ImageIcon,
  LayoutDashboard,
  Settings,
  Trophy,
  Wrench,
} from 'lucide-react';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
import { Button } from '../ui/button';

const menuItems = [
  { href: '/dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { href: '/games', label: 'Stream Games', icon: Gamepad2 },
  { href: '/leaderboard', label: 'Leaderboard', icon: Trophy },
  { href: '/rewards', label: 'Rewards Store', icon: Gift },
  { href: '/ai-coder', label: 'AI Coder', icon: Code2 },
  { href: '/content-studio', label: 'Content Studio', icon: ImageIcon },
  { href: '/bot-settings', label: 'Bot Settings', icon: Bot },
  { href: '/dependencies', label: 'Dependencies', icon: Wrench },
];

export function AppSidebar() {
  const pathname = usePathname();

  return (
    <Sidebar>
      <SidebarHeader>
        <Link
          href="/dashboard"
          className="flex items-center gap-2 font-headline text-lg font-semibold"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="h-6 w-6 text-primary"
          >
            <path d="M10.5 19.5L3 12m0 0l7.5-7.5M3 12h18" />
          </svg>
          <span>StreamVerse</span>
        </Link>
      </SidebarHeader>
      <SidebarMenu className="p-2">
        {menuItems.map(item => (
          <SidebarMenuItem key={item.href}>
            <Button
              asChild
              variant={pathname.startsWith(item.href) ? 'secondary' : 'ghost'}
              className="w-full justify-start"
            >
              <Link href={item.href}>
                <item.icon className="h-4 w-4" />
                <span>{item.label}</span>
              </Link>
            </Button>
          </SidebarMenuItem>
        ))}
      </SidebarMenu>
      <SidebarFooter className='p-2'>
        <Button variant="ghost" className="w-full justify-start">
            <Settings className="h-4 w-4" />
            <span>Settings</span>
        </Button>
      </SidebarFooter>
    </Sidebar>
  );
}
