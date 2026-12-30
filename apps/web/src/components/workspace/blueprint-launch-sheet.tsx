'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { LoaderCircle, Rocket } from 'lucide-react';
import { blueprintCostResources, blueprintMainResourceKey, blueprintPostDeploySteps, databaseTiersIn } from '@soldeck/core';
import type {
  BlueprintDefinition,
  BlueprintLaunchResponse,
  BlueprintParams,
  BlueprintPreviewResponse,
} from '@soldeck/core';
import type { BlueprintTargetOption } from '@/blueprint-targets';
import { useProjectAccess } from '@/components/project-access';
import { maskValue, Sensitive, useSensitivePreferences } from '@/components/sensitive';
import { CopyButton } from '@/components/services/copy-button';
import { ExposureChoice } from '@/components/services/exposure-choice';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { errorMessage, isAbortError, isOverrideCancelled, sendJson, sendWithOverrides } from '@/lib/api';
import { workspaceHref } from '@/lib/workspace-urls';
import {
  blueprintPermissions, blueprintResourceSummary, blueprintTierIn, defaultBlueprintParams, newBlueprintRequestId,
} from './blueprints-model';
import { TIER_DETAIL, formatOptionList } from './resource-form-model';
import { InlineAlert, StatusPill } from './primitives';
import { CostEstimatePanel } from './cost-estimate-panel';
import { BlueprintImageNote } from './blueprint-image';
import { BlueprintSetupNote } from './blueprint-setup';
import { isTagMovedRefusal, withExpectedDigest, type ResolvedImage } from '@/lib/image-api';

const PREVIEW_DEBOUNCE_MS = 220;

export function BlueprintLaunchSheet({
  blueprint,
  targets,
  initialTargetId,
  initialEnvironmentId,
  onOpenChange,
  onLaunched,
}: {
  blueprint: BlueprintDefinition | null;
  targets: readonly BlueprintTargetOption[];
  initialTargetId?: string | null;
  /** Environment to preselect. Used only when it belongs to the preselected project. */
  initialEnvironmentId?: string | null;
  onOpenChange: (open: boolean) => void;
  onLaunched: (environmentId: string, response: BlueprintLaunchResponse, targetId: string) => void;
}) {
  const { hideProjectIds } = useSensitivePreferences();
  const [selectedTargetId, setSelectedTargetId] = useState<string>('');
  const [selectedEnvId, setSelectedEnvId] = useState<string>('');
  const [params, setParams] = useState<BlueprintParams>({ stackPrefix: '' });
  const [requestId, setRequestId] = useState('');
  /** The user confirmed that anyone on the internet can open the service (needed for Public). */
  const [publicConfirmed, setPublicConfirmed] = useState(false);

  const [preview, setPreview] = useState<BlueprintPreviewResponse | null>(null);
  const [previewMatchKey, setPreviewMatchKey] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [launchError, setLaunchError] = useState('');
  /** What the Blueprint's image tag resolves to now, as the sheet shows it; the launch sends its digest. */
  const [imageResolved, setImageResolved] = useState<ResolvedImage | null>(null);
  const [imageRecheck, setImageRecheck] = useState(0);

  const previewControllerRef = useRef<AbortController | null>(null);
  const previewGenRef = useRef(0);

  const selectedTarget = useMemo(
    () => targets.find(item => item.id === selectedTargetId) ?? null,
    [targets, selectedTargetId],
  );
  const selectedEnv = useMemo(
    () => selectedTarget?.environments.find(env => env.id === selectedEnvId) ?? null,
    [selectedTarget, selectedEnvId],
  );
  const envDisambiguators = useMemo(() => {
    const envs = selectedTarget?.environments ?? [];
    const counts = new Map<string, number>();
    for (const env of envs) counts.set(env.name, (counts.get(env.name) ?? 0) + 1);
    const map = new Map<string, string>();
    for (const env of envs) {
      if ((counts.get(env.name) ?? 0) < 2) continue;
      const sameGroup = envs.filter(other => other.name === env.name && other.applicationName === env.applicationName);
      map.set(
        env.id,
        env.applicationName && env.applicationName !== selectedTarget?.projectId && sameGroup.length === 1
          ? env.applicationName
          : env.id.slice(0, 8),
      );
    }
    return map;
  }, [selectedTarget]);

  // Initialize selection and parameters whenever the sheet opens for a blueprint.
  useEffect(() => {
    previewControllerRef.current?.abort();
    previewGenRef.current += 1;
    setPreview(null);
    setPreviewMatchKey('');
    setPreviewError('');
    setLaunchError('');
    setPreviewLoading(false);
    if (!blueprint) return;

    const preferredTarget =
      (initialTargetId && targets.find(t => t.id === initialTargetId)) || targets[0] || null;
    const nextTargetId = preferredTarget?.id ?? '';
    const requestedEnv = initialEnvironmentId && preferredTarget?.id === initialTargetId
      ? preferredTarget.environments.find(env => env.id === initialEnvironmentId)
      : undefined;
    const nextEnvId = requestedEnv?.id ?? preferredTarget?.defaultEnvironmentId ?? preferredTarget?.environments[0]?.id ?? '';
    setSelectedTargetId(nextTargetId);
    setSelectedEnvId(nextEnvId);
    setParams(defaultBlueprintParams(blueprint, preferredTarget?.region));
    setPublicConfirmed(false);
    setRequestId(newBlueprintRequestId());
  }, [blueprint, initialEnvironmentId, initialTargetId, targets]);

  const currentSelectionKey = useMemo(
    // The requestId is part of the key: bucket names end in characters taken from it.
    () => (blueprint && selectedEnv ? JSON.stringify([blueprint.id, selectedTargetId, selectedEnv.id, params, requestId]) : ''),
    [blueprint, selectedTargetId, selectedEnv, params, requestId],
  );

  // Debounced server preview whenever an Environment is selected and stackPrefix is non-empty.
  useEffect(() => {
    if (!blueprint || !selectedEnv || !params.stackPrefix.trim()) {
      previewControllerRef.current?.abort();
      setPreview(null);
      setPreviewMatchKey('');
      setPreviewError('');
      setPreviewLoading(false);
      return;
    }

    const gen = ++previewGenRef.current;
    const keySnapshot = currentSelectionKey;
    const envIdSnapshot = selectedEnv.id;

    const timer = setTimeout(() => {
      previewControllerRef.current?.abort();
      const controller = new AbortController();
      previewControllerRef.current = controller;
      setPreviewLoading(true);
      setPreviewError('');

      void sendJson<BlueprintPreviewResponse>(
        `/api/environments/${encodeURIComponent(envIdSnapshot)}/blueprints/preview`,
        // The same requestId the launch sends, so the preview names exactly what the launch creates.
        { blueprintId: blueprint.id, params, ...(requestId ? { requestId } : {}) },
        { signal: controller.signal },
      )
        .then(result => {
          if (controller.signal.aborted || gen !== previewGenRef.current) return;
          setPreview(result);
          setPreviewMatchKey(keySnapshot);
        })
        .catch(err => {
          if (!controller.signal.aborted && !isAbortError(err) && gen === previewGenRef.current) {
            setPreview(null);
            setPreviewMatchKey('');
            setPreviewError(errorMessage(err, 'Could not preview blueprint resources.'));
          }
        })
        .finally(() => {
          if (!controller.signal.aborted && gen === previewGenRef.current) {
            setPreviewLoading(false);
          }
        });
    }, PREVIEW_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      previewControllerRef.current?.abort();
    };
  }, [blueprint, selectedEnv, params, requestId, currentSelectionKey]);

  const protectedEnvironment = selectedEnv?.protectionTier === 'protected';
  // What the signed-in Google account may do in the chosen project decides; nothing else.
  const { gate } = useProjectAccess(selectedTarget
    ? { cloudTargetId: selectedTarget.id, project: selectedTarget.displayName || selectedTarget.projectId }
    : null);
  const accessReason = blueprint && selectedTarget ? gate(blueprintPermissions(blueprint)) : null;
  const publicReason = selectedTarget ? gate('run.services.setIamPolicy') : null;
  const choosesPublic = params.exposure === 'public';
  // The final steps name the main service and how to open it, for the access chosen above.
  const mainKey = blueprint ? blueprintMainResourceKey(blueprint.id) : undefined;
  const prefix = params.stackPrefix.trim();
  const mainServiceName = (mainKey && preview?.resources.find(res => res.key === mainKey)?.spec.name)
    || (prefix && mainKey ? `${prefix}-${mainKey}` : undefined);
  const postDeploySteps = blueprint ? blueprintPostDeploySteps(blueprint.id, {
    exposure: params.exposure, serviceName: mainServiceName, region: selectedTarget?.region, projectId: selectedTarget?.projectId,
  }) : [];

  const canLaunch =
    blueprint !== null &&
    selectedTarget !== null &&
    selectedEnv !== null &&
    !submitting &&
    !previewLoading &&
    !accessReason &&
    Boolean(params.stackPrefix.trim()) &&
    preview !== null &&
    previewMatchKey === currentSelectionKey &&
    preview.canLaunch &&
    preview.blockers.length === 0 &&
    (!choosesPublic || publicConfirmed);

  function invalidatePreviewAndKey() {
    previewControllerRef.current?.abort();
    previewGenRef.current += 1;
    setPreview(null);
    setPreviewMatchKey('');
    setPreviewError('');
    setLaunchError('');
    setRequestId(newBlueprintRequestId());
  }

  function handleSelectTarget(nextTargetId: string) {
    if (submitting) return;
    invalidatePreviewAndKey();
    setSelectedTargetId(nextTargetId);
    const target = targets.find(item => item.id === nextTargetId) ?? null;
    setSelectedEnvId(target?.defaultEnvironmentId ?? target?.environments[0]?.id ?? '');
    // A tier Cloud SQL does not offer in the new project's region moves to the smallest one it offers.
    setParams(prev => prev.databaseTier ? { ...prev, databaseTier: blueprintTierIn(prev.databaseTier, target?.region) } : prev);
  }

  function handleSelectEnvironment(nextEnvId: string) {
    if (submitting) return;
    invalidatePreviewAndKey();
    setSelectedEnvId(nextEnvId);
  }

  function updateParams(patch: Partial<BlueprintParams>) {
    if (submitting) return;
    invalidatePreviewAndKey();
    if (patch.exposure !== undefined) setPublicConfirmed(false);
    setParams(prev => ({ ...prev, ...patch }));
  }

  async function handleLaunch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canLaunch || !blueprint || !selectedTarget || !selectedEnv) return;
    setSubmitting(true);
    setLaunchError('');
    const submittedTargetId = selectedTarget.id;
    const submittedEnvId = selectedEnv.id;
    const submittedRequestId = requestId;
    try {
      const result = await sendWithOverrides<BlueprintLaunchResponse>(
        `/api/environments/${encodeURIComponent(submittedEnvId)}/blueprints`,
        {
          requestId: submittedRequestId,
          blueprintId: blueprint.id,
          params,
          ...(choosesPublic ? { confirmPublicAccess: publicConfirmed } : {}),
          ...(blueprint.image?.deployOnLaunch ? withExpectedDigest(blueprint.image.reference, imageResolved) : {}),
        },
      );
      onOpenChange(false);
      onLaunched(submittedEnvId, result, submittedTargetId);
    } catch (err) {
      if (isOverrideCancelled(err)) return;
      if (isTagMovedRefusal(err)) setImageRecheck(value => value + 1);
      setLaunchError(errorMessage(err, 'Could not launch blueprint.'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Sheet open={blueprint !== null} onOpenChange={open => { if (!submitting) onOpenChange(open); }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        {blueprint && (
          <form onSubmit={event => void handleLaunch(event)} className="grid gap-5">
            <SheetHeader>
              <div className="flex flex-wrap items-center gap-2">
                <SheetTitle>{blueprint.name}</SheetTitle>
                <StatusPill tone="neutral">Blueprint</StatusPill>
              </div>
              <SheetDescription>
                Choose the destination GCP project and environment, then configure your settings. Soldeck prepares a preview of changes for these resources.
              </SheetDescription>
            </SheetHeader>

            {/* Target Project & Environment Selectors */}
            <div className="grid gap-3 rounded-lg border border-border bg-muted/20 p-3.5 text-xs">
              {targets.length === 0 ? (
                <InlineAlert tone="warning" title="No connected GCP projects">
                  Connect a GCP project on the <Link href="/" className="underline">Projects</Link> page before launching a Blueprint.
                </InlineAlert>
              ) : (
                <>
                  <label className="grid gap-1 font-medium text-foreground">
                    <span>Destination GCP project</span>
                    <select
                      aria-label="Destination GCP project"
                      value={selectedTargetId}
                      disabled={submitting}
                      className="h-8 rounded-md border border-input bg-background px-2 font-mono text-xs"
                      onChange={event => handleSelectTarget(event.target.value)}
                    >
                      {targets.map(target => (
                        <option key={target.id} value={target.id}>
                          {hideProjectIds ? maskValue(target.projectId) : target.projectId}
                          {target.displayName && target.displayName !== target.projectId ? ` (${target.displayName})` : ''}
                        </option>
                      ))}
                    </select>
                  </label>

                  {selectedTarget && selectedTarget.environments.length === 0 ? (
                    <InlineAlert tone="warning" title="This project has no environment yet">
                      This project does not have an Environment yet.{' '}
                      <Link
                        href={workspaceHref(selectedTarget.id)}
                        aria-label={hideProjectIds ? 'Open project workspace' : undefined}
                        className="font-medium underline"
                      >
                        Open <Sensitive value={selectedTarget.projectId} what="project ID" kind="project-id" interactive={false} /> workspace
                      </Link>{' '}
                      to initialize its default Environment, then return to launch this Blueprint.
                    </InlineAlert>
                  ) : selectedTarget && (
                    <label className="grid gap-1 font-medium text-foreground">
                      <span>Destination Environment</span>
                      <select
                        aria-label="Destination Environment"
                        value={selectedEnvId}
                        disabled={submitting}
                        className="h-8 rounded-md border border-input bg-background px-2 font-mono text-xs"
                        onChange={event => handleSelectEnvironment(event.target.value)}
                      >
                        {selectedTarget.environments.map(env => {
                          const disambiguator = envDisambiguators.get(env.id);
                          return (
                            <option key={env.id} value={env.id}>
                              {env.name}{disambiguator ? ` (${disambiguator})` : ''}{env.protectionTier === 'protected' ? ' (Protected)' : ''}
                            </option>
                          );
                        })}
                      </select>
                    </label>
                  )}

                  {selectedEnv && (
                    <p className="text-[11px] text-muted-foreground">
                      {protectedEnvironment
                        ? 'Protected Environment: Soldeck shows a preview of changes and waits for your typed confirmation in Activity before creating resources.'
                        : selectedEnv.reviewChanges
                          ? 'Standard Environment that reviews changes to resources: Soldeck shows a preview of changes and waits for you to apply it in the workspace before creating resources.'
                          : 'Standard Environment: changes apply automatically once the preview is ready.'}
                    </p>
                  )}
                </>
              )}
            </div>

            <div className="grid gap-3 text-xs">
              {blueprint.parameters.map(param => {
                if (param.key === 'stackPrefix') {
                  return (
                    <label key={param.key} className="grid gap-1 font-medium text-foreground">
                      <span>Name prefix (lowercase, max {param.maxLength} chars)</span>
                      <Input
                        aria-label="Name prefix"
                        placeholder="e.g. demo"
                        value={params.stackPrefix}
                        disabled={submitting || !selectedEnv}
                        maxLength={param.maxLength}
                        autoComplete="off"
                        className="font-mono text-xs"
                        onChange={event => updateParams({ stackPrefix: event.target.value })}
                      />
                    </label>
                  );
                }
                if (param.key === 'exposure') {
                  return (
                    <ExposureChoice
                      key={param.key}
                      value={params.exposure ?? param.default}
                      onChange={exposure => updateParams({ exposure })}
                      disabled={submitting || !selectedEnv}
                      publicReason={publicReason}
                      confirmPublic={publicConfirmed}
                      onConfirmPublicChange={setPublicConfirmed}
                      publicWarning={blueprint.publicExposureWarning}
                      help={param.help ?? 'Applies to the main service. Authenticated suits most services: the service gets a URL, and callers must sign in with Google Cloud permission to call it. You can change it later on the service page.'}
                    />
                  );
                }
                if (param.key === 'keepRunning') {
                  const running = params.keepRunning ?? param.default;
                  return (
                    <fieldset key={param.key} disabled={submitting || !selectedEnv} className="grid gap-1.5 text-foreground">
                      <legend className="mb-1 font-medium">{param.label}</legend>
                      {([[true, param.onLabel], [false, param.offLabel]] as const).map(([value, label]) => (
                        <label key={String(value)} className="flex cursor-pointer items-start gap-2 rounded-lg border border-border px-3 py-2">
                          <input type="radio" name="blueprint-keep-running" className="mt-0.5 shrink-0 accent-primary"
                            checked={running === value} onChange={() => updateParams({ keepRunning: value })} />
                          <span>{label}</span>
                        </label>
                      ))}
                    </fieldset>
                  );
                }
                if (param.key === 'databaseTier') {
                  const regionTiers = selectedTarget?.region ? databaseTiersIn(selectedTarget.region) : param.options;
                  const offered = param.options.filter(opt => regionTiers.includes(opt));
                  return (
                    <label key={param.key} className="grid gap-1 font-medium text-foreground">
                      <span>{param.label}</span>
                      <select
                        aria-label="Database tier"
                        value={params.databaseTier ?? param.default}
                        disabled={submitting || !selectedEnv}
                        className="h-8 rounded-md border border-input bg-background px-2 font-mono text-xs"
                        onChange={event => updateParams({ databaseTier: event.target.value as BlueprintParams['databaseTier'] })}
                      >
                        {param.options.map(opt => (
                          <option key={opt} value={opt} disabled={!offered.includes(opt)}>
                            {opt} · {TIER_DETAIL[opt]}
                          </option>
                        ))}
                      </select>
                      {offered.length < param.options.length && (
                        <span className="text-[11px] font-normal text-muted-foreground">
                          Cloud SQL offers only {formatOptionList(offered)} in {selectedTarget?.region}.
                        </span>
                      )}
                    </label>
                  );
                }
                if (param.key === 'pointInTimeRecovery') {
                  return (
                    <label key={param.key} className="flex items-start gap-2 text-foreground">
                      <input
                        type="checkbox"
                        className="mt-0.5 shrink-0"
                        checked={params.pointInTimeRecovery ?? param.default}
                        disabled={submitting || !selectedEnv}
                        onChange={event => updateParams({ pointInTimeRecovery: event.target.checked })}
                      />
                      <span className="grid gap-0.5">
                        <span className="font-medium">{param.label}</span>
                        <span className="text-[11px] text-muted-foreground">{param.help}</span>
                      </span>
                    </label>
                  );
                }
                if (param.key === 'schedule') {
                  return (
                    <label key={param.key} className="grid gap-1 font-medium text-foreground">
                      <span>{param.label}</span>
                      <Input
                        aria-label="Schedule (UTC)"
                        value={params.schedule ?? param.default}
                        disabled={submitting || !selectedEnv}
                        className="font-mono text-xs"
                        onChange={event => updateParams({ schedule: event.target.value })}
                      />
                    </label>
                  );
                }
                return null;
              })}
            </div>

            {previewLoading && (
              <p className="flex items-center gap-2 text-xs text-muted-foreground">
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                Checking resources and name availability…
              </p>
            )}

            {previewError && <InlineAlert tone="danger" title="Preview error">{previewError}</InlineAlert>}

            {preview && preview.blockers.length > 0 && (
              <InlineAlert tone="danger" title="Cannot launch yet">
                <ul className="grid list-disc gap-1 pl-4">
                  {preview.blockers.map((blocker, idx) => (
                    <li key={`${blocker.code}-${idx}`}>{blocker.error}</li>
                  ))}
                </ul>
              </InlineAlert>
            )}

            {preview && preview.resources.length > 0 && (
              <section className="grid gap-2 text-xs">
                <h3 className="font-semibold text-foreground">Resources to provision ({preview.resources.length})</h3>
                <ul className="grid gap-1.5">
                  {preview.resources.map(res => {
                    const summary = blueprintResourceSummary(res, new Set(preview.setup?.secrets.map(secret => secret.name)));
                    return (
                      <li key={res.key} className="grid gap-0.5 rounded-lg border border-border bg-muted/20 px-3 py-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-foreground">{summary.name}</span>
                          <span className="text-[11px] text-muted-foreground">{summary.kindLabel}</span>
                        </div>
                        <span className="text-[11px] text-muted-foreground">{summary.detail}</span>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}

            {preview?.setup && <BlueprintSetupNote setup={preview.setup} />}

            {blueprint.image && (
              <BlueprintImageNote image={blueprint.image} projectId={selectedTarget?.id ?? null}
                serviceName={preview?.resources.find(res => res.key === blueprint.image?.resourceKey)?.spec.name}
                onResolved={setImageResolved} recheck={imageRecheck} afterDatabase={Boolean(blueprint.setup)} />
            )}

            {preview && preview.resources.length > 0 && preview.cost && (
              <CostEstimatePanel region={preview.cost.region} resources={blueprintCostResources(blueprint.id, preview.resources)} />
            )}

            <section className="grid gap-1.5 rounded-lg border border-border bg-muted/20 p-3 text-xs">
              <h3 className="font-semibold text-foreground">Scope &amp; post-deploy steps</h3>
              <ul className="grid list-disc gap-1 pl-4 text-muted-foreground">
                {blueprint.limitations.map((item, idx) => <li key={`lim-${idx}`}>{item}</li>)}
                {postDeploySteps.map((step, idx) => (
                  <li key={`step-${idx}`}>
                    {step.text}
                    {step.command && (
                      <span className="mt-1 flex items-center gap-1 rounded-md border border-border bg-background py-0.5 pl-2 pr-0.5" data-testid="blueprint-proxy-command">
                        <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-foreground">
                          {hideProjectIds && selectedTarget
                            ? step.command.replace(`--project=${selectedTarget.projectId}`, `--project=${maskValue(selectedTarget.projectId)}`)
                            : step.command}
                        </code>
                        <CopyButton value={step.command} label="proxy command" />
                      </span>
                    )}
                  </li>
                ))}
              </ul>
              <p className="mt-1 text-[11px] text-muted-foreground">{blueprint.costEstimate.notes}</p>
            </section>

            {accessReason && <InlineAlert tone="warning">{accessReason}</InlineAlert>}
            {launchError && <InlineAlert tone="danger" title="Launch failed">{launchError}</InlineAlert>}

            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="outline" disabled={submitting} onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <GatedButton type="submit" reason={accessReason} disabled={!canLaunch}>
                {submitting ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Rocket className="size-3.5" aria-hidden="true" />}
                Launch blueprint
              </GatedButton>
            </div>
          </form>
        )}
      </SheetContent>
    </Sheet>
  );
}
