'use client';

/**
 * The project's access summary on the Overview (round 17): what the signed-in Google account can
 * do in this project (its level and one chip per capability), "Check my access again", and a link
 * to the Access tab. Soldeck acts as the user's own account, so there is nothing to set up here.
 * Projects connected by an older Soldeck also show the legacy `soldeck-operator` note.
 * Data comes from `useProjectAccess()` (the workspace's `ProjectAccessProvider`).
 */
import { useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, LoaderCircle, RefreshCw, ShieldCheck, TriangleAlert } from 'lucide-react';
import { cn } from 'cn';
import { AccessLevelBadge, CapabilityChips } from '@/components/capability-chips';
import { LegacyOperatorNote } from '@/components/legacy-operator-note';
import { useProjectAccess } from '@/components/project-access';
import { Button, buttonVariants } from '@/components/ui/button';
import { Panel } from './primitives';

type Tone = 'success' | 'warning' | 'neutral';

const ICON_TONE: Record<Tone, string> = {
  success: 'text-success',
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
  const { access, loading, error, refresh, cloudTargetId, project } = useProjectAccess();
  const [rechecking, setRechecking] = useState(false);

  // A disconnected project cannot be checked; the workspace already says it is disconnected.
  if (disconnected || !cloudTargetId) return null;

  let tone: Tone;
  let icon = <TriangleAlert className="size-4" aria-hidden="true" />;
  let title: string;
  let detail: string;
  if (!access && (loading || rechecking)) {
    tone = 'neutral';
    icon = <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />;
    title = 'Checking what your Google account can do…';
    detail = 'This only reads from Google Cloud.';
  } else if (!access) {
    tone = 'neutral';
    title = 'Could not check your access';
    detail = error || 'Soldeck could not ask Google what your account can do here. Try again.';
  } else if (access.error) {
    tone = 'warning';
    title = 'Could not check your access';
    detail = access.error;
  } else if (access.level === 'full') {
    tone = 'success';
    icon = <CheckCircle2 className="size-4" aria-hidden="true" />;
    title = 'Your Google account has full control here';
    detail = 'Soldeck can do everything it offers in this project, as you.';
  } else if (access.level === 'partial') {
    tone = 'warning';
    title = 'Your Google account has partial control here';
    detail = 'Some actions are turned off. Each one says which permission is missing.';
  } else if (access.level === 'read_only') {
    tone = 'warning';
    title = 'Your Google account can only look here';
    detail = 'Soldeck shows what is in this project, but cannot change it as you.';
  } else {
    tone = 'warning';
    title = 'Your Google account has no access here';
    detail = 'Ask the project owner for access, then check again.';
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
            <span className={cn('mt-0.5 shrink-0', ICON_TONE[tone])}>{icon}</span>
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
      {access && <LegacyOperatorNote cloudTargetId={cloudTargetId} projectId={access.projectId} project={project} />}
    </div>
  );
}
