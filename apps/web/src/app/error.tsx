'use client';

import Link from 'next/link';
import { useEffect, useRef } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { DATABASE_DOWN_TEXT, useHealth } from '@/components/worker-status';

export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  // The error's text is never shown. Whether Soldeck's database is down comes from the server's own health
  // check (GET /api/health), read again now: then the page says so and what to do.
  const health = useHealth();
  const asked = useRef(false);
  useEffect(() => {
    if (health && !asked.current) {
      asked.current = true;
      health.refresh();
    }
  }, [health]);
  const databaseDown = health?.report?.database.status === 'down';
  return (
    <main id="main-content" className="page-content">
      <div className="mx-auto grid max-w-xl gap-4 rounded-xl border border-border bg-card p-6">
        <div className="flex items-center gap-2.5 text-destructive">
          <AlertTriangle className="size-5 shrink-0" aria-hidden="true" />
          <h1 className="text-base font-semibold tracking-tight text-foreground">
            {databaseDown ? "Soldeck's database is not running" : 'Something went wrong'}
          </h1>
        </div>
        <p className="text-sm leading-relaxed text-muted-foreground">
          {databaseDown
            ? `${DATABASE_DOWN_TEXT} Your GCP resources were not modified by this error.`
            : 'Soldeck encountered an unexpected error while loading this page. Your GCP resources were not modified by this error.'}
        </p>
        {error.digest && (
          <p className="font-mono text-xs text-muted-foreground">Reference: {error.digest}</p>
        )}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button type="button" size="sm" onClick={reset}>
            <RotateCcw className="size-3.5" aria-hidden="true" />
            Try again
          </Button>
          <Link href="/" className={buttonVariants({ size: 'sm', variant: 'outline' })}>
            Back to Projects
          </Link>
        </div>
      </div>
    </main>
  );
}
