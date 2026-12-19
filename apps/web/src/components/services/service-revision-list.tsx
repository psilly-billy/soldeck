'use client';

import Link from 'next/link';
import { ArrowUpRight, GitCommitHorizontal, ScrollText, Tag } from 'lucide-react';
import type { ExternalResourceRevisionOrExecution } from '@soldeck/core';
import { deploymentWasStaged, rolloutReasonLabel } from './deployment-outcome';
import { CandidateHealthCheck } from './candidate-health-check';
import { DetailEmptyState } from '@/components/resource-detail/detail-states';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive, SensitiveProjectText, useSensitivePreferences } from '@/components/sensitive';
import { maskProjectText } from '@/lib/sensitive-preferences';
import { StartedByText } from '@/components/started-by';
import { Button } from '@/components/ui/button';
import { imageDeploymentChip, revisionImageLabel, upstreamImageOf } from '@/lib/image-reference';
import { workspaceHref } from '@/lib/workspace-urls';
import { KindIcon, Panel, StatusBadge } from '@/components/workspace/primitives';
import { statusFromCloudRunConditions } from '@/components/workspace/resource-status';
import { RevisionConditionNotice, RevisionSendAllButton } from './service-traffic-controls';
import type { ServiceDetailProps, ServiceObservation, ServiceDeploymentSummary } from './service-detail-model';

type ServiceOverviewData = NonNullable<ServiceObservation['serviceOverview']>;

/** The Deployments tab list: each Cloud Run revision with its deployment, traffic action and logs. */
export function ServiceRevisionList({
  revisions, deploymentsByRevision, environment, target, origin, resourceId, effectiveTraffic, desiredTraffic,
  latestReadyRevision, etag, disabledReason, deploymentUrl, onTrafficChanged, onViewLogs,
}: {
  revisions: ExternalResourceRevisionOrExecution[];
  deploymentsByRevision: Map<string, ServiceDeploymentSummary>;
  environment: ServiceDetailProps['environment'];
  target: Pick<ServiceDetailProps['target'], 'id' | 'projectId'>;
  origin: ServiceDetailProps['origin'];
  resourceId: string;
  effectiveTraffic: NonNullable<ServiceOverviewData['effectiveTraffic']>;
  desiredTraffic: NonNullable<ServiceOverviewData['desiredTraffic']>;
  latestReadyRevision: string | undefined;
  etag: string | undefined;
  disabledReason: string | null;
  deploymentUrl: string | null;
  onTrafficChanged: () => void;
  onViewLogs: (revisionId: string) => void;
}) {
  const { hideProjectIds } = useSensitivePreferences();
  return revisions.length === 0 ? (
    <DetailEmptyState
      icon={<KindIcon kind="service" size={18} />}
      title="No deployments yet"
      cause="GCP returned no Cloud Run revisions for this Service."
    />
  ) : (
    <Panel className="overflow-hidden">
      <ul className="divide-y divide-border">
        {revisions.map(revision => {
          const deployment = deploymentsByRevision.get(revision.id);
          return (
            <li key={revision.id} className="grid gap-2 px-4 py-3.5 sm:px-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="break-all font-mono text-[13px] font-semibold text-foreground">{revision.id}</span>
                    <StatusBadge
                      status={statusFromCloudRunConditions({
                        conditions: revision.conditions,
                        reconciling: revision.reconciling,
                        fallbackStatus: revision.status,
                      })}
                    />
                    {typeof revision.trafficPercent === 'number' && revision.trafficPercent > 0 && (
                      <span className="rounded-full border border-primary/25 bg-primary/10 px-2 py-0.5 font-mono text-[11px] font-medium text-primary">
                        {revision.trafficPercent}% traffic
                      </span>
                    )}
                    {revision.tags?.map(tag => (
                      <span key={tag} className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-foreground/85">
                        <Tag size={10} aria-hidden="true" />
                        {tag}
                      </span>
                    ))}
                  </div>
                  <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                    {revision.createdAt && <RelativeTime value={revision.createdAt} prefix="Created" />}
                    {deployment && (
                      <>
                        <span aria-hidden="true">·</span>
                        {environment ? (
                          <Link
                            href={workspaceHref(target.id, environment.id, { tab: 'deployments' })}
                            className="inline-flex items-center gap-1 font-mono text-primary underline-offset-2 hover:underline"
                          >
                            <GitCommitHorizontal size={12} aria-hidden="true" />
                            {deployment.commitSha.slice(0, 7) || imageDeploymentChip(deployment)}
                            <ArrowUpRight size={11} aria-hidden="true" />
                          </Link>
                        ) : (
                          <span className="inline-flex items-center gap-1 font-mono text-foreground/85">
                            <GitCommitHorizontal size={12} aria-hidden="true" />
                            {deployment.commitSha.slice(0, 7) || imageDeploymentChip(deployment)}
                          </span>
                        )}
                        {deployment.startedBy
                          ? <StartedByText startedBy={deployment.startedBy} />
                          : <span>by {deployment.actor.includes('@') ? <Sensitive value={deployment.actor} what="email address" /> : deployment.actor}</span>}
                      </>
                    )}
                  </p>
                  {revision.image && (
                    <p className="mt-1 break-all font-mono text-[11px] text-muted-foreground"
                      title={hideProjectIds ? maskProjectText(upstreamImageOf(revision.image), target.projectId) : upstreamImageOf(revision.image)}>
                      <SensitiveProjectText text={revisionImageLabel(revision.image, deployment)} projectId={target.projectId} />
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <RevisionSendAllButton
                    origin={origin}
                    resourceId={resourceId}
                    revision={revision}
                    deployment={deployment?.baselineTraffic?.length && deployment.status === 'succeeded' ? deployment : undefined}
                    effectiveTraffic={effectiveTraffic}
                    desiredTraffic={desiredTraffic}
                    latestReadyRevision={latestReadyRevision}
                    etag={etag}
                    disabledReason={disabledReason}
                    onSubmitted={onTrafficChanged}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onViewLogs(revision.id)}
                  >
                    <ScrollText className="size-3.5" aria-hidden="true" />
                    Logs
                  </Button>
                </div>
              </div>

              {deployment && deploymentWasStaged(deployment) && deployment.mode === 'automatic' && !revision.trafficPercent && (
                <p className="text-xs text-muted-foreground">
                  Revision staged with 0% traffic. {deployment.rolloutReason ? rolloutReasonLabel[deployment.rolloutReason] : 'Automatic promotion did not run.'}
                </p>
              )}
              {deploymentUrl && deployment && deploymentWasStaged(deployment) && (
                  <CandidateHealthCheck
                    url={deploymentUrl}
                    resourceId={resourceId}
                    deploymentId={deployment.id}
                    revision={revision.id}
                    traffic={effectiveTraffic}
                    desiredTraffic={desiredTraffic}
                    etag={etag}
                    disabledReason={disabledReason}
                    onTrafficRequested={onTrafficChanged}
                  />
                )}
              <RevisionConditionNotice conditions={revision.conditions} trafficPercent={revision.trafficPercent} />
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}
