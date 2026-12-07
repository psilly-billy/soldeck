'use client';

import Link from 'next/link';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';

export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main id="main-content" className="page-content">
      <div className="mx-auto grid max-w-xl gap-4 rounded-xl border border-border bg-card p-6">
        <div className="flex items-center gap-2.5 text-destructive">
          <AlertTriangle className="size-5 shrink-0" aria-hidden="true" />
          <h1 className="text-base font-semibold tracking-tight text-foreground">Something went wrong</h1>
        </div>
        <p className="text-sm leading-relaxed text-muted-foreground">
          Soldeck encountered an unexpected error while loading this page. Your GCP resources were not modified by this error.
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
