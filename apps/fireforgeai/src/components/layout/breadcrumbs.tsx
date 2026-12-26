'use client';

import * as React from 'react';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
import { ChevronRight } from 'lucide-react';

export function Breadcrumbs() {
  const pathname = usePathname();
  const pathParts = pathname.split('/').filter(part => part);

  if (pathParts.length === 0) return null;

  const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

  return (
    <nav aria-label="Breadcrumb" className="hidden md:flex items-center space-x-2 text-sm">
      <Link href="/dashboard" className="text-muted-foreground hover:text-foreground transition-colors">
        StreamVerse
      </Link>
      {pathParts.map((part, index) => {
        const href = '/' + pathParts.slice(0, index + 1).join('/');
        const isLast = index === pathParts.length - 1;
        const text = capitalize(part.replace(/-/g, ' '));

        return (
          <React.Fragment key={href}>
            <ChevronRight className="h-4 w-4 text-muted-foreground" />
            <Link
              href={href}
              className={isLast ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground transition-colors'}
              aria-current={isLast ? 'page' : undefined}
            >
              {text}
            </Link>
          </React.Fragment>
        );
      })}
    </nav>
  );
}
