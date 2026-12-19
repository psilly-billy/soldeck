'use client';

/**
 * Limited capabilities of the signed-in Google account in one project, as small chips. When every
 * capability is full, nothing renders here (the "Full control" badge says it once; the full
 * breakdown stays on the project's Access & setup page). Missing permissions show on hover and in
 * a "What's missing" fold-out, so nothing depends on hovering (phones).
 */
import { cn } from 'cn';
import {
  GCP_CAPABILITIES, GCP_CAPABILITY_IDS,
  type GcpCapabilityLevel, type GcpProjectAccess, type GcpProjectAccessLevel,
} from '../../../../packages/core/src/gcp-permissions';

const LEVEL_LABEL: Record<GcpCapabilityLevel, string> = {
  full: 'Full',
  partial: 'Partial',
  view: 'View only',
  none: 'No access',
};

const LEVEL_TONE: Record<GcpCapabilityLevel, string> = {
  full: 'border-success/40 bg-success/10 text-foreground',
  partial: 'border-warning/40 bg-warning/10 text-foreground',
  view: 'border-border bg-muted/50 text-foreground',
  none: 'border-border bg-transparent text-muted-foreground',
};

const PROJECT_LEVEL_LABEL: Record<GcpProjectAccessLevel, string> = {
  full: 'Full control',
  partial: 'Partial control',
  read_only: 'Read-only',
  none: 'No access',
};

/** "Full control", "Partial control", "Read-only", "No access", or why it could not be checked. */
export function accessLevelLabel(access: Pick<GcpProjectAccess, 'level' | 'error'> | null | undefined): string {
  if (!access) return 'Not checked yet';
  if (access.error) return 'Could not check';
  return PROJECT_LEVEL_LABEL[access.level];
}

export function AccessLevelBadge({ access, className }: {
  access: Pick<GcpProjectAccess, 'level' | 'error'> | null | undefined;
  className?: string;
}) {
  const tone = !access || access.error
    ? 'border-border text-muted-foreground'
    : access.level === 'full' ? 'border-success/40 bg-success/10 text-foreground'
      : access.level === 'partial' ? 'border-warning/40 bg-warning/10 text-foreground'
        : 'border-border bg-muted/50 text-foreground';
  return (
    <span className={cn('inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium', tone, className)}
      title={access?.error ?? undefined}>
      {accessLevelLabel(access)}
    </span>
  );
}

export function CapabilityChips({ access, className }: { access: GcpProjectAccess; className?: string }) {
  if (access.error) {
    return <p className={cn('text-xs text-muted-foreground', className)}>Soldeck could not ask Google: {access.error}</p>;
  }
  const limited = GCP_CAPABILITY_IDS
    .map(id => access.capabilities.find(capability => capability.id === id))
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry && entry.level !== 'full'));
  if (limited.length === 0) return null;
  const missing = limited.filter(entry => entry.missing.length > 0);
  return (
    <div className={cn('grid gap-1.5', className)}>
      <ul className="flex flex-wrap gap-1.5" aria-label="Limited access in this project">
        {limited.map(entry => {
          const capability = GCP_CAPABILITIES[entry.id];
          const title = entry.missing.length
            ? `${capability.description} Missing: ${entry.missing.join(', ')}`
            : capability.description;
          return (
            <li key={entry.id} title={title}
              className={cn('inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px]', LEVEL_TONE[entry.level])}>
              <span className="font-medium">{capability.label}</span>
              <span className="text-muted-foreground">{LEVEL_LABEL[entry.level]}</span>
            </li>
          );
        })}
      </ul>
      {missing.length > 0 && (
        <details className="text-[11px] text-muted-foreground">
          <summary className="w-fit cursor-pointer select-none hover:text-foreground">What&apos;s missing</summary>
          <ul className="mt-1 grid gap-1 pl-1">
            {missing.map(entry => (
              <li key={entry.id} className="break-words">
                <span className="font-medium text-foreground">{GCP_CAPABILITIES[entry.id].label}:</span>{' '}
                <span className="font-mono">{entry.missing.join(', ')}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
