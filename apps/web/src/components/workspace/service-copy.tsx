'use client';

/**
 * The receiving end of "Copy to another environment" (docs/adr/0034): the panel an environment
 * shows when its address names a service of another environment to copy here
 * (`?copyEnvironmentId=<id>&copyServiceId=<id>`, and `&copyToServiceId=<id>` for a service that exists
 * here; without it a new service).
 *
 * The address carries ids only. What is copied is read from the server here
 * (`GET /api/environments/{id}/services/{serviceId}/copy-plan`), which checks again that the
 * signed-in account reaches both environments and that the copy is allowed. The panel then lists
 * the steps and opens the forms this environment already has, filled in: the deploy form for a new
 * service or a new image, the service form for settings. Each is saved by the person, so the
 * preview, approval, permission checks and Protected confirmations are the usual ones.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { COPY_SERVICE_LABEL } from '@soldeck/core';
import { ContainerImageDeploy } from '@/components/services/container-image-deploy';
import { copyPlanUrl } from '@/components/services/copy-service-dialog';
import { exposureFromSpec } from '@/components/services/service-exposure';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import { errorMessage, fetchJson, isAbortError } from '@/lib/api';
import type { ServiceCopyPlan } from '../../../../../packages/db/src/service-copy';
import { imageDeployInitialProps } from './agent-proposals';
import type { WorkspaceResource } from './model';
import { InlineAlert, Panel, StatusPill } from './primitives';
import { ResourceForm } from './resource-form';
import { SheetHeading, useLastPresent } from './sheet-heading';
import { useWorkspace, type ResourceFormState } from './workspace-context';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CopyIntent {
  sourceEnvironmentId: string;
  serviceId: string;
  /** The service here that takes the copy. Null: a new service. */
  targetServiceId: string | null;
}

/** Reads `?copyEnvironmentId=&copyServiceId=` and `&copyToServiceId=`. Anything that is not an id is no intent. */
export function readCopyIntent(search: string): CopyIntent | null {
  const query = new URLSearchParams(search);
  const sourceEnvironmentId = query.get('copyEnvironmentId');
  const serviceId = query.get('copyServiceId');
  if (!sourceEnvironmentId || !serviceId || !UUID.test(sourceEnvironmentId) || !UUID.test(serviceId)) return null;
  const copyTo = query.get('copyToServiceId');
  if (copyTo !== null && !UUID.test(copyTo)) return null;
  return { sourceEnvironmentId, serviceId, targetServiceId: copyTo };
}

/** Rewrites the copy in the page's address without a navigation: gone once closed, and naming the new service once it exists. */
function writeIntent(intent: CopyIntent | null) {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const url = new URL(window.location.href);
    for (const name of ['copyEnvironmentId', 'copyServiceId', 'copyToServiceId']) url.searchParams.delete(name);
    if (intent) {
      url.searchParams.set('copyEnvironmentId', intent.sourceEnvironmentId);
      url.searchParams.set('copyServiceId', intent.serviceId);
      if (intent.targetServiceId) url.searchParams.set('copyToServiceId', intent.targetServiceId);
    }
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // Ignore synthetic test URLs that cannot be updated via replaceState.
  }
}

type StepId = 'settings' | 'image' | 'create' | 'cpu';

interface Step {
  id: StepId;
  title: string;
  detail: string;
  action: string;
  /** Why the step cannot be opened now. Null when it can. */
  blocked: string | null;
}

/** The copy of a service from another environment that this page's address asks for. Renders nothing without one. */
export function ServiceCopySection({
  disconnected = false, pollIntervalMs, imageDebounceMs,
}: {
  disconnected?: boolean;
  /** Optional override passed to `ContainerImageDeploy` (for tests). */
  pollIntervalMs?: number;
  /** Optional override passed to `ContainerImageDeploy` (for tests). */
  imageDebounceMs?: number;
} = {}) {
  const { target: project, environment, protectedEnvironment, resources, ready, locked, lockReason, refresh } = useWorkspace();
  const [intent, setIntent] = useState<CopyIntent | null>(null);
  const [plan, setPlan] = useState<ServiceCopyPlan | null>(null);
  const [error, setError] = useState('');
  const [done, setDone] = useState<ReadonlySet<StepId>>(new Set());
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [imageOpen, setImageOpen] = useState(false);
  const imageSheetRef = useRef<HTMLDivElement>(null);
  const [form, setForm] = useState<{ state: ResourceFormState; session: number } | null>(null);
  const shownForm = useLastPresent(form);
  const [formSubmitting, setFormSubmitting] = useState(false);

  // Read after mounting: the server renders this page without the browser's address.
  useEffect(() => {
    setIntent(readCopyIntent(window.location.search));
  }, []);

  // `intent` is the copy the page opened with. It decides the steps, also after a new service was created from it.
  useEffect(() => {
    if (!intent) return;
    const controller = new AbortController();
    fetchJson<ServiceCopyPlan>(copyPlanUrl(intent.sourceEnvironmentId, intent.serviceId, environment.id, intent.targetServiceId), { signal: controller.signal })
      .then(loaded => {
        if (controller.signal.aborted) return;
        if (loaded?.target) setPlan(loaded);
        else setError('Could not read this copy. Start it again from the service you want to copy.');
      })
      .catch(failure => {
        if (controller.signal.aborted || isAbortError(failure)) return;
        setError(errorMessage(failure, 'Could not read this copy. Start it again from the service you want to copy.'));
      });
    return () => controller.abort();
  }, [intent, environment.id]);

  const close = useCallback(() => {
    writeIntent(null);
    setIntent(null);
    setPlan(null);
    setError('');
    setImageOpen(false);
    setForm(null);
  }, []);

  const markDone = useCallback((step: StepId) => setDone(current => new Set([...current, step])), []);

  if (!intent) return null;
  if (error) {
    return (
      <Panel className="mt-4 grid gap-3 p-4 sm:p-5" data-testid="service-copy">
        <InlineAlert tone="danger" title="This copy cannot be made">{error}</InlineAlert>
        <div className="flex justify-end"><Button type="button" variant="outline" size="sm" onClick={close}>Close</Button></div>
      </Panel>
    );
  }
  if (!plan?.target) return null;

  const { source, target } = plan;
  const managedService = (id: string | null | undefined): WorkspaceResource | null =>
    (id ? (resources ?? []).find(item => item.origin === 'managed' && item.kind === 'service' && item.id === id) ?? null : null);
  const onto = managedService(target.service?.id);
  const created = managedService(createdId);
  const notNow = disconnected ? 'Reconnect this project before copying into it.' : locked ? lockReason : null;
  // The services of this page are still loading, or the one to copy onto was deleted meanwhile.
  const ontoMissing = target.service && !onto
    ? ready ? `Could not find ${target.service.name} in this environment. Refresh the page.` : 'Loading this environment.'
    : null;

  const steps: Step[] = target.service
    ? [
      ...(target.differences.length ? [{
        id: 'settings' as const, title: 'Update settings', action: 'Review settings',
        detail: target.differences.map(difference => `${difference.label}: ${difference.current} to ${difference.next}`).join(', '),
        blocked: notNow ?? ontoMissing,
      }] : []),
      ...(target.imageDiffers ? [{
        id: 'image' as const, title: 'Deploy image', action: 'Review image',
        detail: source.image ?? '', blocked: notNow ?? ontoMissing,
      }] : []),
    ]
    : [
      {
        id: 'create' as const, title: 'Create the service with its image', action: 'Review new service',
        detail: source.image ?? '', blocked: disconnected ? 'Reconnect this project before copying into it.' : null,
      },
      // The deploy form has no field for it, so it is set on the service once that exists.
      ...(target.newService?.spec.cpuAlwaysAllocated === true ? [{
        id: 'cpu' as const, title: 'Turn on CPU always allocated', action: 'Review setting',
        detail: `On in ${source.environmentName}. The form of a new service cannot set it, so it is set once the service exists.`,
        blocked: !done.has('create') ? 'Create the service first.'
          : notNow ?? (created?.provisioned ? null : 'Wait until the new service is set up.'),
      }] : []),
    ];
  const allDone = steps.length > 0 && steps.every(step => done.has(step.id));

  function openSettings(resource: WorkspaceResource, spec: Record<string, unknown>, step: StepId) {
    if (!resource.managed) return;
    const prefilled: WorkspaceResource = { ...resource, managed: { ...resource.managed, spec } };
    setForm(current => ({
      session: (current?.session ?? shownForm?.session ?? 0) + 1,
      state: { kind: 'service', resource: prefilled, onSaved: () => markDone(step) },
    }));
  }

  function open(step: Step) {
    if (step.blocked) return;
    if (step.id === 'create' || step.id === 'image') setImageOpen(true);
    else if (step.id === 'settings' && onto && target.editSpec) openSettings(onto, target.editSpec, 'settings');
    else if (step.id === 'cpu' && created?.managed) openSettings(created, { ...created.managed.spec, cpuAlwaysAllocated: true }, 'cpu');
  }

  const imageInitial = imageDeployInitialProps({
    kind: 'service', isNewService: !target.service, resourceId: target.service?.id ?? null,
    serviceName: target.service?.name ?? target.suggestedName ?? '',
    spec: target.newService?.spec ?? onto?.managed?.spec ?? null, image: source.image,
  });
  const intro = (
    <div data-testid="service-copy-intro">
      <InlineAlert tone="info" title={`Filled in from ${source.serviceName} in ${source.environmentName}`}>
        <p>Check each value before you continue. Nothing changes until you do.</p>
      </InlineAlert>
    </div>
  );

  return (
    <>
      <Panel className="mt-4 grid gap-4 border-primary/30 p-4 sm:p-5" data-testid="service-copy">
        <div className="flex min-w-0 items-start gap-2.5">
          <Copy size={16} className="mt-0.5 shrink-0 text-primary" aria-hidden="true" />
          <div className="min-w-0">
            <h2 className="break-words text-sm font-semibold leading-snug text-foreground">
              Copying <span className="font-mono">{source.serviceName}</span> from <span className="font-mono">{source.environmentName}</span>
            </h2>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              {target.service
                ? <>Onto <span className="font-mono">{target.service.name}</span> in this environment. </>
                : 'Into a new service in this environment. '}
              Nothing changes until you save or deploy in a step below.
            </p>
          </div>
        </div>

        {steps.length === 0 ? (
          <InlineAlert tone="info" title="Nothing to copy">
            <p>
              <span className="font-mono">{target.service?.name}</span> already runs the same image with the same settings
              as <span className="font-mono">{source.serviceName}</span> in <span className="font-mono">{source.environmentName}</span>.
            </p>
          </InlineAlert>
        ) : (
          <ol className="grid gap-2" aria-label="Steps of this copy">
            {steps.map((step, index) => {
              const finished = done.has(step.id);
              return (
                <li key={step.id} data-testid="service-copy-step" data-step={step.id} data-done={finished ? 'true' : 'false'}
                  className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-border px-3.5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-medium text-foreground">{index + 1}. {step.title}</p>
                    <p className="mt-0.5 break-words text-xs leading-relaxed text-muted-foreground">{step.detail}</p>
                    {!finished && step.blocked && (
                      <p className="mt-1 text-xs leading-relaxed text-muted-foreground" data-testid="service-copy-step-reason">{step.blocked}</p>
                    )}
                  </div>
                  {finished ? (
                    <StatusPill tone="success"><Check size={12} aria-hidden="true" /> Done</StatusPill>
                  ) : (
                    <Button type="button" size="sm" variant={index === steps.findIndex(item => !done.has(item.id)) ? 'default' : 'outline'}
                      disabled={step.blocked !== null} onClick={() => open(step)}>
                      {step.action}
                    </Button>
                  )}
                </li>
              );
            })}
          </ol>
        )}

        {allDone && (
          <p className="text-xs leading-relaxed text-muted-foreground" data-testid="service-copy-finished">
            Every step was sent. Follow the change and the deploy on this page as usual.
          </p>
        )}

        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer font-medium text-foreground">What is not copied</summary>
          <ul className="mt-1.5 grid list-disc gap-1 pl-5 leading-relaxed" data-testid="service-copy-not-copied">
            {target.notCopied.map(line => <li key={line}>{line}</li>)}
          </ul>
        </details>

        <div className="flex justify-end border-t border-border pt-3">
          <Button type="button" variant="outline" size="sm" onClick={close}>{allDone || steps.length === 0 ? 'Done' : 'Close'}</Button>
        </div>
      </Panel>

      <Sheet open={imageOpen} onOpenChange={setImageOpen}>
        {/* Focus starts on the sheet, not the image field: a focused field scrolls to the end of a long address. */}
        <SheetContent ref={imageSheetRef} initialFocus={imageSheetRef} tabIndex={-1}
          className="gap-0 p-0 outline-none data-[side=right]:w-full data-[side=right]:sm:max-w-2xl">
          <div className="flex min-h-0 flex-1 flex-col">
            <SheetHeading
              className="border-b border-border px-6 py-5 pr-16"
              icon={<Copy size={17} />}
              title={target.service
                ? <>Deploy the copied image to <span className="font-mono">{target.service.name}</span></>
                : <>{COPY_SERVICE_LABEL}: new service</>}
              description={`Filled in from ${source.serviceName} in ${source.environmentName}. Nothing happens until you click Deploy below.`}
            />
            <div className="grid min-h-0 flex-1 content-start gap-5 overflow-y-auto px-6 py-5">
              {intro}
              <ContainerImageDeploy
                key={`${source.serviceId}:${target.service?.id ?? 'new'}`}
                environmentId={environment.id}
                cloudTargetId={project.id}
                region={project.defaultRegion}
                protectedName={protectedEnvironment ? environment.name : undefined}
                reviewChanges={environment.reviewChanges === true}
                pollIntervalMs={pollIntervalMs}
                imageDebounceMs={imageDebounceMs}
                initialImage={imageInitial.image}
                initialName={imageInitial.name}
                initialSizing={imageInitial.sizing}
                initialExposure={imageInitial.exposure}
                initialEnv={imageInitial.env}
                firstStep={1}
                target={target.service ? { id: target.service.id, name: target.service.name, exposure: exposureFromSpec(onto?.managed?.spec) } : null}
                onDeploymentRequested={() => {
                  // The sheet stays open: the form follows the rollout it just started.
                  markDone('image');
                  void refresh();
                }}
                onServiceCreated={({ resourceId }) => {
                  markDone('create');
                  setCreatedId(resourceId);
                  // Only the address changes: a reload then finds the service that exists, not a second new one.
                  writeIntent({ ...intent, targetServiceId: resourceId });
                  // Like the service form: once the change exists, the sheet closes so its preview is in view.
                  setImageOpen(false);
                  void refresh();
                }}
              />
            </div>
          </div>
        </SheetContent>
      </Sheet>

      <Sheet open={form !== null} onOpenChange={next => { if (!next && !formSubmitting) setForm(null); }}>
        <SheetContent className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
          {shownForm && (
            <ResourceForm
              key={shownForm.session}
              state={shownForm.state}
              submitting={formSubmitting}
              setSubmitting={setFormSubmitting}
              onClose={() => setForm(null)}
              intro={intro}
            />
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}
