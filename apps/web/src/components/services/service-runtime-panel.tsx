'use client';

import type { ReactNode } from 'react';
import { Sensitive, SensitiveServiceAccount } from '@/components/sensitive';
import { Panel } from '@/components/workspace/primitives';
import type { ServiceDetailProps, ServiceObservation } from './service-detail-model';

type ServiceOverviewData = NonNullable<ServiceObservation['serviceOverview']>;

/** Overview panel: the Service's runtime settings as Cloud Run reports them. */
export function ServiceRuntimePanel({ overview, target, region, serviceName }: {
  overview: ServiceOverviewData;
  target: Pick<ServiceDetailProps['target'], 'projectId'>;
  region: string;
  serviceName: string;
}) {
  const runtimeFacts: Array<[string, string]> = overview ? [
    ['Full resource name', overview.nativeResourceName ?? `projects/${target.projectId}/locations/${region}/services/${serviceName}`],
    ['Service account', overview.serviceAccount ?? 'Default Compute Engine SA'],
    ['Latest ready revision', overview.latestReadyRevision ?? 'None'],
    ['Latest created revision', overview.latestCreatedRevision ?? 'None'],
    ['Container image', overview.image ?? 'Not reported'],
    ['CPU / Memory', `${overview.cpu ?? '—'} vCPU · ${overview.memory ?? '—'}`],
    ['Container port', typeof overview.port === 'number' ? String(overview.port) : '—'],
    ['Concurrency', typeof overview.concurrency === 'number' ? `${overview.concurrency} req/instance` : '—'],
    ['Request timeout', overview.timeout ?? '—'],
    ['Scaling', `${overview.minInstances ?? 0} – ${overview.maxInstances ?? 'auto'} instances`],
  ] : [];
  return (
  <Panel className="grid gap-4 p-5">
    <h2 className="text-sm font-semibold tracking-tight text-foreground">Runtime configuration (checked in GCP)</h2>
    <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
      {runtimeFacts.map(([label, value]) => {
        let rendered: ReactNode = value;
        if (label === 'Service account' && overview.serviceAccount) {
          rendered = <SensitiveServiceAccount email={overview.serviceAccount} className="break-all" />;
        } else if (label === 'Full resource name' && value.includes(target.projectId)) {
          const idx = value.indexOf(target.projectId);
          rendered = (
            <>
              {value.slice(0, idx)}
              <Sensitive value={target.projectId} what="project ID" kind="project-id" />
              {value.slice(idx + target.projectId.length)}
            </>
          );
        }
        return (
          <div key={label} className="min-w-0">
            <dt className="text-[11px] text-muted-foreground">{label}</dt>
            <dd className="mt-0.5 break-all font-mono text-xs text-foreground">{rendered}</dd>
          </div>
        );
      })}
    </dl>

    {(overview.envVarNames?.length || overview.secretRefs?.length) ? (
      <div className="grid gap-3 border-t border-border pt-4 sm:grid-cols-2">
        <div>
          <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Plain env vars (names only)
          </p>
          {overview.envVarNames?.length ? (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {overview.envVarNames.map(name => (
                <code key={name} className="rounded-md border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  {name}
                </code>
              ))}
            </div>
          ) : (
            <p className="mt-1 text-xs text-muted-foreground">None configured.</p>
          )}
        </div>
        <div>
          <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Secret Manager bindings
          </p>
          {overview.secretRefs?.length ? (
            <ul className="mt-1.5 grid gap-1 font-mono text-[11px] text-foreground">
              {overview.secretRefs.map(ref => (
                <li key={`${ref.envName}-${ref.secret}`} className="break-all">
                  {ref.envName} <span className="text-muted-foreground">← {ref.secret}@{ref.version}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-xs text-muted-foreground">None bound.</p>
          )}
        </div>
      </div>
    ) : null}
  </Panel>
  );
}
