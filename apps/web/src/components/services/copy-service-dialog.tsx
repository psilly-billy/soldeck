'use client';

/**
 * "Copy to another environment" on a service's page: choose the environment, read what the copy
 * would do there, and continue to that environment. Nothing is written here. Continue only opens
 * the target environment with the ids of the source in its address; its own forms, filled in from
 * a copy plan the server works out again there, are what the person saves (service-copy.tsx).
 */
import { useEffect, useId, useState } from 'react';
import { cn } from 'cn';
import { ShieldCheck } from 'lucide-react';
import { COPY_NO_ENVIRONMENT_REASON } from '@soldeck/core';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { InlineAlert } from '@/components/workspace/primitives';
import { errorMessage, fetchJson, isAbortError } from '@/lib/api';
import { workspaceHref } from '@/lib/workspace-urls';
import type { ServiceCopyPlan, ServiceCopyTarget } from '../../../../../packages/db/src/service-copy';

/** The address of the copy plan of one service, for a target environment and the service there (`null`: a new one). */
export function copyPlanUrl(sourceEnvironmentId: string, serviceId: string, targetEnvironmentId?: string, targetServiceId?: string | null): string {
  const base = `/api/environments/${encodeURIComponent(sourceEnvironmentId)}/services/${encodeURIComponent(serviceId)}/copy-plan`;
  if (!targetEnvironmentId) return base;
  const query = new URLSearchParams({ targetEnvironmentId });
  if (targetServiceId !== undefined) query.set('targetServiceId', targetServiceId ?? 'new');
  return `${base}?${query.toString()}`;
}

/**
 * The target environment's address with the copy to make there. It carries ids only: the image and
 * every setting are read again from the server on that page, so nothing in the address is trusted.
 */
export function copyTargetHref(plan: ServiceCopyPlan, target: ServiceCopyTarget): string {
  return workspaceHref(target.cloudTargetId, target.environmentId, {
    query: {
      copyEnvironmentId: plan.source.environmentId,
      copyServiceId: plan.source.serviceId,
      ...(target.service ? { copyToServiceId: target.service.id } : {}),
    },
  });
}

const NEW_SERVICE = 'new';

/** What the copy does in the chosen environment: the image, the settings, and what stays as it is. */
export function CopySummary({ plan, target }: { plan: ServiceCopyPlan; target: ServiceCopyTarget }) {
  const nothing = target.service !== null && !target.imageDiffers && target.differences.length === 0;
  return (
    <div className="grid gap-3 text-[13px]" data-testid="copy-summary">
      {nothing ? (
        <InlineAlert tone="info" title="Nothing to copy">
          <p>
            <span className="font-mono">{target.service!.name}</span> in <span className="font-mono">{target.environmentName}</span> already
            runs the same image with the same settings.
          </p>
        </InlineAlert>
      ) : (
        <>
          <div className="grid gap-1">
            <p className="font-medium text-foreground">
              {target.service
                ? target.imageDiffers ? 'Image it will run' : 'Image (already the same there)'
                : 'Image the new service will run'}
            </p>
            <code className="break-all rounded-lg border border-border bg-muted/40 px-2.5 py-1.5 font-mono text-xs text-foreground" data-testid="copy-image">
              {plan.source.image}
            </code>
          </div>
          {target.service ? (
            target.differences.length > 0 ? (
              <div className="overflow-x-auto rounded-xl border border-border">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-border bg-muted/50 text-[11px] font-medium text-muted-foreground">
                      <th scope="col" className="px-3 py-2">Setting</th>
                      <th scope="col" className="px-3 py-2">There now</th>
                      <th scope="col" className="px-3 py-2">After the copy</th>
                    </tr>
                  </thead>
                  <tbody>
                    {target.differences.map(difference => (
                      <tr key={difference.setting} className="border-t border-border first:border-t-0" data-testid="copy-difference">
                        <th scope="row" className="px-3 py-2 font-medium text-foreground">{difference.label}</th>
                        <td className="px-3 py-2 font-mono text-muted-foreground">{difference.current}</td>
                        <td className="px-3 py-2 font-mono text-foreground">{difference.next}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-muted-foreground">Its settings are already the same. Only the image changes.</p>
            )
          ) : (
            <div className="grid gap-1">
              <p className="font-medium text-foreground">Settings the new service starts with</p>
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-xl border border-border px-3 py-2 text-xs">
                {target.settings.map(row => (
                  <div key={row.setting} className="contents" data-testid="copy-setting">
                    <dt className="text-muted-foreground">{row.label}</dt>
                    <dd className="font-mono text-foreground">{row.value}</dd>
                  </div>
                ))}
                {target.newService && target.newService.variables.length > 0 && (
                  <div className="contents" data-testid="copy-variables">
                    <dt className="text-muted-foreground">Environment variables</dt>
                    <dd className="break-words font-mono text-foreground">{target.newService.variables.join(', ')}</dd>
                  </div>
                )}
              </dl>
            </div>
          )}
        </>
      )}
      <div className="grid gap-1">
        <p className="font-medium text-foreground">Not copied</p>
        <ul className="grid list-disc gap-1 pl-5 text-xs leading-relaxed text-muted-foreground" data-testid="copy-not-copied">
          {target.notCopied.map(line => <li key={line}>{line}</li>)}
        </ul>
      </div>
    </div>
  );
}

export function CopyServiceDialog({
  open, onOpenChange, sourceEnvironmentId, serviceId, serviceName, navigate = href => window.location.assign(href),
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sourceEnvironmentId: string;
  serviceId: string;
  serviceName: string;
  /** Opens the target environment. Tests pass their own. */
  navigate?: (href: string) => void;
}) {
  const serviceSelectId = useId();
  const [plan, setPlan] = useState<ServiceCopyPlan | null>(null);
  const [environmentId, setEnvironmentId] = useState<string | null>(null);
  // `undefined`: let the server take the service that already has the proposed name; `null`: a new service.
  const [targetServiceId, setTargetServiceId] = useState<string | null | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    fetchJson<ServiceCopyPlan>(copyPlanUrl(sourceEnvironmentId, serviceId, environmentId ?? undefined, targetServiceId), { signal: controller.signal })
      .then(loaded => {
        if (controller.signal.aborted) return;
        setPlan(loaded);
        setLoading(false);
      })
      .catch(failure => {
        if (controller.signal.aborted || isAbortError(failure)) return;
        setError(errorMessage(failure, 'Could not work out this copy. Try again.'));
        setLoading(false);
      });
    return () => controller.abort();
  }, [open, sourceEnvironmentId, serviceId, environmentId, targetServiceId]);

  function handleOpenChange(next: boolean) {
    if (!next) {
      setPlan(null);
      setEnvironmentId(null);
      setTargetServiceId(undefined);
      setError('');
    }
    onOpenChange(next);
  }

  const target = plan?.target && plan.target.environmentId === environmentId ? plan.target : null;
  const nothing = target !== null && target.service !== null && !target.imageDiffers && target.differences.length === 0;
  const candidates = plan?.candidates ?? [];

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
        <div className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Copy <span className="font-mono">{serviceName}</span> to another environment</DialogTitle>
            <DialogDescription>
              Continue opens the other environment with its usual forms filled in from this service. Nothing changes until you
              save or deploy there.
            </DialogDescription>
          </DialogHeader>

          {plan && candidates.length > 0 && (
            <div role="radiogroup" aria-label="Environment to copy to" className="grid gap-2">
              {candidates.map(candidate => {
                const selected = environmentId === candidate.environmentId;
                return (
                  <button
                    key={candidate.environmentId}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={!candidate.allowed}
                    onClick={() => {
                      setEnvironmentId(candidate.environmentId);
                      setTargetServiceId(undefined);
                    }}
                    className={cn(
                      'grid gap-0.5 rounded-xl border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-70',
                      selected ? 'border-primary/50 bg-primary/[0.06]' : 'border-border hover:bg-muted/60',
                    )}
                  >
                    <span className="flex flex-wrap items-center gap-2 text-[13px] font-medium text-foreground">
                      <span className="font-mono">{candidate.name}</span>
                      {candidate.protected && (
                        <span className="inline-flex items-center gap-1 text-xs font-normal text-muted-foreground">
                          <ShieldCheck size={13} aria-hidden="true" /> Protected
                        </span>
                      )}
                      {!candidate.sameProject && <span className="text-xs font-normal text-muted-foreground">in project {candidate.project}</span>}
                    </span>
                    {candidate.reason && <span className="text-xs leading-relaxed text-muted-foreground">{candidate.reason}</span>}
                  </button>
                );
              })}
            </div>
          )}
          {plan && candidates.length === 0 && (
            <InlineAlert tone="info">{COPY_NO_ENVIRONMENT_REASON}</InlineAlert>
          )}

          {target && target.services.length > 0 && (
            <label htmlFor={serviceSelectId} className="grid gap-1.5 text-[13px] font-medium text-foreground">
              Copy onto
              <NativeSelect
                id={serviceSelectId}
                value={target.service?.id ?? NEW_SERVICE}
                onChange={event => setTargetServiceId(event.target.value === NEW_SERVICE ? null : event.target.value)}
              >
                <NativeSelectOption value={NEW_SERVICE}>
                  {target.suggestedName ? `A new service (${target.suggestedName})` : 'A new service'}
                </NativeSelectOption>
                {target.services.map(service => (
                  <NativeSelectOption key={service.id} value={service.id}>{service.name}</NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
          )}
          {target && !target.service && (
            <p className="text-xs leading-relaxed text-muted-foreground" data-testid="copy-new-name">
              {target.suggestedName
                ? <>The new service is proposed as <span className="font-mono text-foreground">{target.suggestedName}</span>. You can change the name in the form.</>
                : 'You choose the name of the new service in the form.'}
              {' '}A service name is used once per project and region, so the copy cannot keep the name it has here.
            </p>
          )}

          {error && <InlineAlert tone="danger">{error}</InlineAlert>}
          {loading && !error && <p className="text-xs text-muted-foreground" role="status">Reading what the copy would do…</p>}
          {plan && target && !loading && !error && <CopySummary plan={plan} target={target} />}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>Cancel</Button>
            <Button
              type="button"
              disabled={!plan || !target || loading || Boolean(error) || nothing}
              onClick={() => { if (plan && target) navigate(copyTargetHref(plan, target)); }}
            >
              Continue
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
