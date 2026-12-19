'use client';

/**
 * The project's access notice on the Overview when access is partial (so Needs attention does not
 * list it) or the check request failed before returning an answer. Omitted when every capability
 * is full (the full breakdown stays on Access & setup) and when read-only, no access, or a check
 * error is already shown in Overview's "Needs attention" list.
 */
import { useState } from 'react';
import Link from 'next/link';
import { RefreshCw, ShieldCheck, TriangleAlert } from 'lucide-react';
import { cn } from 'cn';
import { AccessLevelBadge, CapabilityChips } from '@/components/capability-chips';
import { useProjectAccess } from '@/components/project-access';
import { Button, buttonVariants } from '@/components/ui/button';
import { Panel } from './primitives';

type Tone = 'warning' | 'neutral';

const ICON_TONE: Record<Tone, string> = {
  warning: 'text-warning',
  neutral: 'text-muted-foreground',
};

export function OnboardingCard({
  disconnected = false,
  accessHref,
  onOpenAccess,
  className,
}: {
  disconnected?: boolean;
  /** Direct link to the project's Access tab (`/projects/{id}?tab=access`). */
  accessHref?: string;
  /** Callback alternative when a link href is not supplied. */
  onOpenAccess?: () => void;
  className?: string;
}) {
  const { access, loading, error, refresh, cloudTargetId } = useProjectAccess();
  const [rechecking, setRechecking] = useState(false);

  // A disconnected project cannot be checked; stay quiet while loading so full-access projects do not flash.
  if (disconnected || !cloudTargetId || (!access && (loading || rechecking))) return null;

  if (access) {
    // Overview's "Needs attention" panel already reports check errors, read-only, and no-access states.
    if (access.error || access.level === 'read_only' || access.level === 'none') return null;
    // Full control needs no banner on Overview; the full breakdown stays on Access & setup.
    const hasLimited = access.capabilities.some(entry => entry.level !== 'full');
    if (!hasLimited) return null;
  }

  let tone: Tone;
  let title: string;
  let detail: string;
  if (!access) {
    tone = 'neutral';
    title = 'Could not check your access';
    detail = error || 'Soldeck could not ask Google what your account can do here. Try again.';
  } else if (access.level === 'partial') {
    tone = 'warning';
    title = 'Your Google account has partial control here';
    detail = 'Some actions are turned off. Each one says which permission is missing.';
  } else {
    tone = 'warning';
    title = 'Some read-only areas are limited here';
    detail = 'Your Google account can make changes, but cannot view every area.';
  }

  async function recheck() {
    setRechecking(true);
    try {
      await refresh();
    } finally {
      setRechecking(false);
    }
  }

  return (
    <div className={cn('grid gap-3', className)}>
      <Panel
        role="region"
        aria-label="Your access"
        className={cn('grid gap-3 px-4 py-3 sm:px-5', tone === 'warning' && 'border-warning/30 bg-warning/5')}
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2.5">
            <span className={cn('mt-0.5 shrink-0', ICON_TONE[tone])}>
              <TriangleAlert className="size-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">{title}</p>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{detail}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {access && <AccessLevelBadge access={access} />}
            <Button type="button" size="xs" variant="ghost" disabled={rechecking || loading} onClick={() => void recheck()}>
              <RefreshCw className={cn('size-3.5', rechecking && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
              {rechecking ? 'Checking…' : 'Check my access again'}
            </Button>
            {accessHref ? (
              <Link href={accessHref} className={buttonVariants({ size: 'xs', variant: 'outline' })}>
                <ShieldCheck className="size-3.5" aria-hidden="true" />
                Access
              </Link>
            ) : onOpenAccess ? (
              <Button type="button" size="xs" variant="outline" onClick={onOpenAccess}>
                <ShieldCheck className="size-3.5" aria-hidden="true" />
                Access
              </Button>
            ) : null}
          </div>
        </div>
        {access && !access.error && <CapabilityChips access={access} />}
      </Panel>
    </div>
  );
}
