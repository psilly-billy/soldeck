'use client';

/**
 * "What your account can do here": one chip per area (Deploy, Databases, Access, …) with how much
 * the signed-in Google account can do in this project, read from Google with testIamPermissions.
 * Soldeck adds nothing on top: these chips are the only thing that disables a control.
 */
import { LoaderCircle, RefreshCw } from 'lucide-react';
import {
  GCP_CAPABILITIES, type GcpCapabilityAccess, type GcpCapabilityLevel,
} from '../../../../../packages/core/src/gcp-permissions';
import { useProjectAccess } from '@/components/project-access';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive, useSensitivePreferences } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import type { Tone } from './model';
import { StatusPill } from './primitives';

export const CAPABILITY_LEVEL_LABELS: Record<GcpCapabilityLevel, string> = {
  full: 'Full',
  partial: 'Partial',
  view: 'View only',
  none: 'None',
};

const LEVEL_TONES: Record<GcpCapabilityLevel, Tone> = {
  full: 'success',
  partial: 'warning',
  view: 'neutral',
  none: 'danger',
};

/** Hover text: what the area covers and, when something is missing, which permissions. */
export function capabilityChipTitle(entry: GcpCapabilityAccess): string {
  const capability = GCP_CAPABILITIES[entry.id];
  return entry.missing.length > 0
    ? `${capability.description} Missing: ${entry.missing.join(', ')}.`
    : capability.description;
}

export function AccountAccessStrip({ disconnected = false }: { disconnected?: boolean }) {
  const { access, loading, error, refresh, project } = useProjectAccess();
  const { hideProjectIds } = useSensitivePreferences();

  return (
    <div className="grid gap-2" role="region" aria-label="What your account can do here">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-xs font-semibold text-foreground">What your account can do here</h4>
        <div className="flex flex-wrap items-center gap-2">
          {access?.checkedAt && !loading && (
            <span className="text-[11px] text-muted-foreground">
              Checked <RelativeTime value={access.checkedAt} />
            </span>
          )}
          <Button type="button" size="xs" variant="outline" disabled={loading || disconnected} onClick={() => void refresh()}>
            {loading ? <LoaderCircle className="size-3 animate-spin" aria-hidden="true" /> : <RefreshCw className="size-3" aria-hidden="true" />}
            Check my access again
          </Button>
        </div>
      </div>
      {loading && !access ? (
        <p className="text-xs text-muted-foreground" role="status">Checking what your Google account can do…</p>
      ) : access?.error ? (
        <p className="text-xs text-muted-foreground">
          Soldeck could not ask Google what your account can do in <Sensitive value={project} what="project ID" kind="project-id" />: {access.error} Nothing is turned off here; Google decides when you act.
        </p>
      ) : access ? (
        <ul className="flex flex-wrap gap-1.5" aria-label={hideProjectIds ? 'Your access in this project' : `Your access in ${project}`}>
          {access.capabilities.map(entry => (
            <li key={entry.id} data-testid={`capability-${entry.id}`}>
              <StatusPill tone={LEVEL_TONES[entry.level]} title={capabilityChipTitle(entry)}>
                {GCP_CAPABILITIES[entry.id].label}: {CAPABILITY_LEVEL_LABELS[entry.level]}
              </StatusPill>
            </li>
          ))}
        </ul>
      ) : error ? (
        <p className="text-xs text-muted-foreground">{error} Nothing is turned off here; Google decides when you act.</p>
      ) : null}
    </div>
  );
}
