'use client';

import { cn } from 'cn';
import { effectiveTrafficMatches } from '@soldeck/core';
import type { ExternalResourceRevisionOrExecution } from '@soldeck/core';
import { Panel, StatusPill } from '@/components/workspace/primitives';
import { TrafficSplitEditor, type TrafficControlsPayload } from './service-traffic-controls';
import { type ServiceDetailProps, type ServiceObservation, servingSettingsNote } from './service-detail-model';
import { TrafficAllocationList } from './traffic-allocation-list';

type ServiceOverviewData = NonNullable<ServiceObservation['serviceOverview']>;

/** Overview panel: the traffic Cloud Run serves now, the desired split when it differs, and the split editor. */
export function ServiceTrafficPanel({
  origin, resourceId, overview, revisions, effectiveTraffic, desiredTraffic, latestReadyRevision, control, disabledReason, onSubmitted,
}: {
  origin: ServiceDetailProps['origin'];
  resourceId: string;
  overview: ServiceObservation['serviceOverview'];
  revisions: ExternalResourceRevisionOrExecution[];
  effectiveTraffic: NonNullable<ServiceOverviewData['effectiveTraffic']>;
  desiredTraffic: NonNullable<ServiceOverviewData['desiredTraffic']>;
  latestReadyRevision: string | undefined;
  control: TrafficControlsPayload['control'] | null;
  disabledReason: string | null;
  onSubmitted: () => void;
}) {
  const trafficDiverged = Boolean(overview && !effectiveTrafficMatches(desiredTraffic, effectiveTraffic, latestReadyRevision));
  const servingNote = servingSettingsNote(overview);
  return (
    <Panel className="grid content-start gap-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold tracking-tight text-foreground">Traffic routing</h2>
        {trafficDiverged && <StatusPill tone="progress">Desired differs from effective</StatusPill>}
      </div>
      {servingNote && (
        <p data-testid="serving-settings" className={cn('text-sm', servingNote.current ? 'text-muted-foreground' : 'text-foreground')}>
          {servingNote.text}
        </p>
      )}
      <TrafficAllocationList
        title="Effective traffic (serving now)"
        allocations={effectiveTraffic}
        serving
        latestReadyRevision={latestReadyRevision}
        emptyCopy="No revision is currently receiving traffic."
      />
      {trafficDiverged && (
        <div className="border-t border-border pt-3.5">
          <TrafficAllocationList
            title="Desired traffic (target configuration)"
            allocations={desiredTraffic}
            emptyCopy="No desired traffic targets declared."
          />
        </div>
      )}
      <TrafficSplitEditor
        origin={origin}
        resourceId={resourceId}
        revisions={revisions}
        effectiveTraffic={effectiveTraffic}
        desiredTraffic={desiredTraffic}
        latestReadyRevision={latestReadyRevision}
        etag={overview?.etag}
        control={control}
        disabledReason={disabledReason}
        onSubmitted={onSubmitted}
      />
    </Panel>
  );
}
