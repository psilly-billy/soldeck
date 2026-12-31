'use client';

/**
 * Shared resource list for the Resources tab.
 *
 * Managed Resources (created by Soldeck) and External Resources (discovered in GCP)
 * render through one row component and one layout; only `OriginBadge` tells them
 * apart. Creating, editing, rotating, and removing all happen in sheets and dialogs
 * owned by the workspace shell, so the canvas stays a calm, scannable list.
 */
import { useId, useState, type ComponentType, type ReactNode } from 'react';
import Link from 'next/link';
import {
  ArrowRight, ArrowUpRight, DatabaseBackup, Import, LoaderCircle, MoreHorizontal, Pencil, Play, Plus, RotateCw, ScrollText, Search, Trash2, Unlink, X,
  type LucideProps,
} from 'lucide-react';
import { cn } from 'cn';
import { RelativeTime } from '@/components/relative-time';
import { SensitiveProjectText, useSensitivePreferences } from '@/components/sensitive';
import { maskProjectText } from '@/lib/sensitive-preferences';
import { Button } from '@/components/ui/button';
import { useProjectAccess } from '@/components/project-access';
import { GatedButton } from '@/components/ui/gated-button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Menu as MenuPrimitive } from '@base-ui/react/menu';
import { Input } from '@/components/ui/input';
import { ORIGIN_LABELS } from '@/lib/ui-labels';
import { resourceDetailHref, resourceDetailHrefIfAny } from '@/lib/workspace-urls';
import { serviceExposure as exposureFromSpec, type ServiceExposure } from '@soldeck/core';
import { secretVariablesByWorkload, sharedSecretVariable } from '@/components/secrets/secret-variables-model';
// Leaf module: the `@soldeck/core` barrel pulls in node:crypto.
import { databaseVersion, databaseVersionLabel } from '../../../../../packages/core/src/database-engines';
import { scheduleTargetSummary } from '../../../../../packages/core/src/external-resources';
import { topicPublishers, topicPullers, topicPushTargets } from '../../../../../packages/core/src/topics';
import { alertSummary, alertsWatching, parseAlertSpec } from '../../../../../packages/core/src/alerts';
import { firewallSummary, serviceFirewall } from '../../../../../packages/core/src/service-firewall';
import { cdnSummary, serviceCdn } from '../../../../../packages/core/src/service-cdn';
import type { ManagedResource } from '@soldeck/core';
import { errorMessage, isOverrideCancelled } from '@/lib/api';
import { BackupConfirmDialog, backupStoppedReason } from '@/components/databases/backup-confirm';
import { boundWorkloadLabel, type BoundWorkload } from './bound-workloads-model';
import { BoundWorkloadNames, RemoveBindingButton, useBoundWorkloads } from './bound-workloads';
import { DeployButton } from './deploy-button';
import { NewResourceMenu } from './new-resource-menu';
import {
  deleteActionLabel, isActiveOwnershipChange, isManageableKind, RESOURCE_KINDS, secretNeedsValue, type ResourceKind, type ResourceOrigin, type WorkspaceResource,
} from './model';
import {
  CREATE_PERMISSION, DATABASE_BACKUP_PERMISSION, deletePermissions, SECRET_VERSION_PERMISSION, UPDATE_PERMISSION, gateOptional,
} from './resource-permissions';
import { resourceDisplayStatus } from './resource-status';
import {
  EmptyState, InlineAlert, KindIcon, OriginBadge, Panel, SectionHeader, StatusBadge, StatusDot,
} from './primitives';
import { useWorkspace } from './workspace-context';
import { ACTIVE_OPERATION_STATES } from '@/lib/active-states';
import { useConsoleHref } from '@/components/google-account';

/** Who can reach a Soldeck-configured service, as a short chip. */
const EXPOSURE_CHIP: Record<ServiceExposure, string> = {
  internal: 'Internal only',
  authenticated: 'Authenticated',
  public: 'Public: anyone on the internet',
};

/* ------------------------------------------------------------------ */
/* Reading `spec`: every field may be missing or malformed.            */
/* ------------------------------------------------------------------ */

export function specText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function specNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function specList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
}

/** `STANDARD` → `Standard`. */
export function storageClassLabel(storageClass: string): string {
  return storageClass[0].toUpperCase() + storageClass.slice(1).toLowerCase();
}

interface MetaPart {
  key: string;
  node: ReactNode;
}

/** Bound Services and Jobs named in a row before the rest collapse into a count. */
const MAX_BOUND_SHOWN = 3;

/** Cloud Scheduler's state of a schedule made outside Soldeck, as one word. */
const SCHEDULE_STATE: Record<string, string> = {
  enabled: 'Enabled', paused: 'Paused', disabled: 'Disabled', failed: 'Last change failed',
};

/** A schedule made outside Soldeck: when it runs (as Cloud Scheduler has it), its state, and what it starts. */
function scheduleParts(resource: WorkspaceResource): MetaPart[] {
  const metadata = resource.external?.metadata ?? {};
  const cadence = specText(metadata.schedule);
  const timeZone = specText(metadata.timeZone);
  const state = SCHEDULE_STATE[resource.status];
  const target = scheduleTargetSummary(metadata);
  return [
    { key: 'gcp', node: RESOURCE_KINDS.schedule.gcpName },
    ...(cadence ? [{
      key: 'schedule',
      node: <><span className="font-mono text-[11px] text-foreground/80">{cadence}</span>{timeZone && ` (${timeZone})`}</>,
    }] : []),
    ...(state ? [{ key: 'state', node: state }] : []),
    ...(target ? [{ key: 'target', node: target }] : []),
  ];
}

function alertSummaryText(spec: Record<string, unknown>): string | null {
  try {
    return alertSummary(parseAlertSpec(spec));
  } catch {
    return null;
  }
}

/** Kind-specific facts for the muted line under a resource name. */
function summaryParts(
  resource: WorkspaceResource,
  liveDiskSizeGb: number | undefined,
  boundWorkloads: readonly BoundWorkload[],
  managed: readonly ManagedResource[] = [],
): MetaPart[] {
  if (resource.kind === 'schedule') return scheduleParts(resource);
  if (!resource.managed) {
    const version = resource.kind === 'database' ? specText(resource.external?.metadata?.databaseVersion) : null;
    return [
      { key: 'gcp', node: RESOURCE_KINDS[resource.kind].gcpName },
      ...(version ? [{ key: 'version', node: databaseVersionLabel(version) }] : []),
    ];
  }
  // Services and jobs show what runs now; the desired settings until the resource exists.
  const live = resource.kind === 'service' || resource.kind === 'job' ? resource.managed.appliedSpec : null;
  const spec = live ?? resource.managed.spec ?? {};
  const parts: MetaPart[] = [];
  const add = (key: string, node: ReactNode | null | false) => {
    if (node !== null && node !== false && node !== '') parts.push({ key, node });
  };
  const cpu = specText(spec.cpuPreset);
  const memory = specText(spec.memoryPreset);

  if (resource.kind === 'service') {
    if (resource.adopted) {
      add('adopted', 'Adopted · configuration remains external');
    }
    const min = specNumber(spec.minInstances);
    const max = specNumber(spec.maxInstances);
    const ingress = specText(spec.ingress);
    add('driver', 'Cloud Run');
    add('cpu', cpu && `${cpu} vCPU`);
    add('memory', memory);
    add('instances', max === null
      ? null
      : min === null ? `Up to ${max} instance${max === 1 ? '' : 's'}` : `${min}–${max} instances`);
    // Soldeck sets who can reach the services it configures; an adopted service keeps its IAM in GCP.
    const exposure = resource.adopted ? null : exposureFromSpec(spec);
    add('ingress', exposure ? EXPOSURE_CHIP[exposure]
      : ingress === 'public' ? 'All ingress' : ingress === 'private' ? 'Internal ingress' : null);
    const firewall = resource.adopted ? null : serviceFirewall(spec);
    add('firewall', firewall && `Firewall: ${firewallSummary(firewall)}`);
    const cdn = resource.adopted ? null : serviceCdn(spec);
    add('cdn', cdn && `Caching: ${cdnSummary(cdn)}`);
  } else if (resource.kind === 'job') {
    const schedule = specText(spec.schedule);
    const timeZone = specText(spec.timeZone);
    add('schedule', schedule
      ? <>Scheduled <span className="font-mono text-[11px] text-foreground/80">{schedule}</span> ({timeZone && timeZone !== 'Etc/UTC' ? timeZone : 'UTC'})</>
      : 'On demand');
    add('cpu', cpu && `${cpu} vCPU`);
    add('memory', memory);
  } else if (resource.kind === 'database') {
    const version = databaseVersion(spec);
    const storage = liveDiskSizeGb ?? specNumber(spec.storageGb);
    add('version', version ? databaseVersionLabel(version) : null);
    add('tier', specText(spec.tierPreset));
    add('availability', spec.availabilityType === 'REGIONAL' ? 'Regional HA' : null);
    add('storage', storage !== null && `${storage} GB`);
  } else if (resource.kind === 'secret') {
    const appliedSpec = resource.managed.appliedSpec ?? {};
    const version = specText(spec.version) ?? (specNumber(spec.version) !== null ? String(spec.version) : null);
    const appliedVersion = specText(appliedSpec.version) ?? (specNumber(appliedSpec.version) !== null ? String(appliedSpec.version) : null);
    const hasValue = spec.hasValue === true || version !== null;
    const mountedInWorkloads = appliedSpec.hasValue === true || appliedVersion !== null;
    add('version', version ? `Version ${version}` : hasValue ? 'Value set' : 'No value yet');
    const bound = specList(spec.boundWorkloads);
    if (bound.length > 0) {
      // The chosen variable name of each bound workload, or the default: one name when they all agree.
      const named = { ...spec, name: resource.name };
      const envName = sharedSecretVariable(named);
      const perWorkload = secretVariablesByWorkload(named);
      const needsSync = hasValue && (!mountedInWorkloads || (version && appliedVersion && version !== appliedVersion));
      add('env', (
        <span title={envName === null ? perWorkload.map(entry => `${entry.variable} on ${entry.workload}`).join(', ') : undefined}>
          env <span className="font-mono text-[11px] text-foreground/80">{envName ?? perWorkload.map(entry => entry.variable).join(', ')}</span>
          {!hasValue ? ' (set a value to mount it)' : needsSync ? ' (pending apply)' : ''}
        </span>
      ));
    }
  } else if (resource.kind === 'topic') {
    const publishers = topicPublishers(spec);
    const push = topicPushTargets(spec).map(target => target.service);
    const pullers = topicPullers(spec);
    const formatNames = (list: string[]) => (list.length > 2 ? `${list.slice(0, 2).join(', ')} +${list.length - 2}` : list.join(', '));
    add('publishers', publishers.length > 0 && `Publishers: ${formatNames(publishers)}`);
    add('push', push.length > 0 && `Push: ${formatNames(push)}`);
    add('pullers', pullers.length > 0 && `Pull: ${formatNames(pullers)}`);
  } else if (resource.kind === 'alert') {
    add('alert', alertSummaryText(spec));
  } else {
    const storageClass = specText(spec.storageClass);
    add('class', storageClass && `${storageClassLabel(storageClass)} storage`);
  }
  if (resource.kind === 'service' || resource.kind === 'job' || resource.kind === 'database') {
    const watching = alertsWatching(managed, resource.kind, resource.name);
    if (watching.length > 0) {
      add('alerts', watching.length === 1 ? `1 alert: ${watching[0]!.name}` : `${watching.length} alerts`);
    }
  }
  // The line shows the live settings: say when newer ones wait for approval or are being applied.
  if (live && resource.pendingChange && resource.pendingChange !== 'recovery_required') {
    add('pending', <span className="text-foreground">
      {resource.pendingChange === 'awaiting_confirmation' ? 'Change waiting for approval' : 'Change being applied'}
    </span>);
  }

  if (RESOURCE_KINDS[resource.kind].group === 'data') {
    // Removed Services and Jobs are listed first so a dangling binding is never hidden in "and N more".
    const bound = [...boundWorkloads].sort((a, b) => Number(b.removed) - Number(a.removed));
    const shown = bound.slice(0, MAX_BOUND_SHOWN);
    add('bound', bound.length > 0 && (
      <span title={bound.length > shown.length ? `Bound to ${bound.map(boundWorkloadLabel).join(', ')}` : undefined}>
        Bound to <BoundWorkloadNames workloads={shown} />
        {bound.length > shown.length && ` and ${bound.length - shown.length} more`}
      </span>
    ));
  }
  if (parts.length === 0) add('gcp', RESOURCE_KINDS[resource.kind].gcpName);
  return parts;
}

/* ------------------------------------------------------------------ */
/* Row                                                                 */
/* ------------------------------------------------------------------ */

interface ContextualAction {
  label: string;
  icon: ComponentType<LucideProps>;
  /** Day-2 Operation to start; absent for Rotate, which opens its sheet. */
  operationType?: 'job_run' | 'db_backup';
  failure: string;
  inFlight: string;
}

const CONTEXTUAL: Partial<Record<ResourceKind, ContextualAction>> = {
  database: {
    label: 'Back up', icon: DatabaseBackup, operationType: 'db_backup',
    failure: 'Could not back up Database', inFlight: 'A backup of this Database is in progress. Follow it on the Activity tab.',
  },
  secret: { label: 'Rotate', icon: RotateCw, failure: '', inFlight: '' },
};


/**
 * Disabled buttons ignore pointer events, so their own `title` never shows on hover.
 * The explanation lives on this wrapper instead, plus a visually hidden copy that the
 * button names in `aria-describedby` so screen readers announce it too.
 */
export function Explained({ reason, id, children }: { reason?: string | null; id?: string; children: ReactNode }) {
  if (!reason) return <>{children}</>;
  return (
    <span title={reason} className="inline-flex cursor-not-allowed">
      {children}
      {id && <span id={id} className="sr-only">{reason}</span>}
    </span>
  );
}

/** Labelled row actions share one width on wide screens so they line up as columns. */
const ACTION_BUTTON = 'text-[13px] @4xl:w-24';

const NAME_CLASS = 'min-w-0 max-w-full truncate font-mono text-[13px] font-semibold leading-5 text-foreground';
const NAME_LINK_CLASS = cn(
  NAME_CLASS,
  'rounded-sm underline-offset-2 decoration-foreground/30 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
);

/** One resource, Managed or External, in the single shared row layout. */
export function ResourceRow({ resource }: { resource: WorkspaceResource }) {
  const {
    target, environment, contextEnvParam, rotate, openForm, askRemove, openAdopt, openRelease, ownershipChanges,
    runOperation, notify, openActivity, locked, lockReason, operations, liveDatabaseStates, managed,
  } = useWorkspace();
  const { hideProjectIds } = useSensitivePreferences();
  const nameTitle = hideProjectIds ? maskProjectText(resource.name, target.projectId) : resource.name;
  const [starting, setStarting] = useState(false);
  const [confirmingBackup, setConfirmingBackup] = useState(false);
  const reasonId = useId();
  const boundWorkloads = useBoundWorkloads(resource);
  const { gate } = useProjectAccess();

  const kind = RESOURCE_KINDS[resource.kind];
  const isManaged = resource.origin === 'managed';
  const detailEnvId = contextEnvParam ?? environment.id;
  // A schedule made outside Soldeck has no detail page: its row carries everything Soldeck knows.
  const detailHref = resourceDetailHrefIfAny(resource, { environmentId: detailEnvId });
  const contextual = CONTEXTUAL[resource.kind];
  const ContextualIcon = contextual?.icon;
  const notProvisioned = resource.provisioned
    ? null
    : `Available once this ${kind.label} is provisioned in GCP.`;

  const inFlight = !!contextual?.operationType && operations.some(operation =>
    operation.resourceId === resource.id &&
    operation.operationType === contextual.operationType &&
    ACTIVE_OPERATION_STATES.has(operation.status));
  const contextualBusy = starting || inFlight;
  const stoppedReason = contextual?.operationType === 'db_backup'
    ? backupStoppedReason(liveDatabaseStates[resource.id])
    : null;
  const contextualAccessReason = contextual
    ? gate(resource.kind === 'database' ? DATABASE_BACKUP_PERMISSION : SECRET_VERSION_PERMISSION)
    : null;
  const contextualReason = contextualAccessReason ?? notProvisioned ?? (inFlight ? contextual?.inFlight : null) ?? stoppedReason;

  // One canonical status for this resource everywhere it is listed.
  const displayStatus = resourceDisplayStatus(resource, operations, liveDatabaseStates);
  const contextualLabel = resource.kind === 'secret' && secretNeedsValue(resource) ? 'Set value' : contextual?.label;

  const activeOwnership = resource.kind === 'service'
    ? ownershipChanges.find(item =>
      isActiveOwnershipChange(item) &&
      item.identity.nativeName === (resource.managed?.adoption?.identity.nativeName ?? resource.name) &&
      item.identity.region === resource.region)
    : undefined;
  const ownershipActionLabel = activeOwnership?.status === 'recovery_required'
    ? 'Recover'
    : activeOwnership
      ? 'Review'
      : null;

  // The Google account's permission first, then state: a disabled action says why, never vanishes.
  const stateReason = resource.busy
    ? `A change to this ${kind.label} is in progress.`
    : locked ? (lockReason ?? 'Changes are paused.') : null;
  const structuralReason = gateOptional(gate, UPDATE_PERMISSION[resource.kind]) ?? stateReason;
  // A resource Soldeck did not create is deleted in Google Cloud directly: only a missing permission disables it.
  // Removing the last database Soldeck created here also needs the network cleanup permission.
  const deleteReason = gate(deletePermissions(resource, managed)) ?? (isManaged ? stateReason : null);

  function onContextual() {
    if (!contextual) return;
    if (!contextual.operationType) {
      rotate(resource);
      return;
    }
    // A backup is a real, billed Cloud SQL operation: confirm before starting it.
    setConfirmingBackup(true);
  }

  async function runContextual() {
    if (!contextual?.operationType) return;
    setStarting(true);
    try {
      await runOperation({
        operationType: contextual.operationType,
        ownership: resource.origin,
        resourceId: resource.id,
      });
    } catch (error) {
      if (isOverrideCancelled(error)) return;
      notify({
        tone: 'danger',
        title: `${contextual.failure} ${resource.name}`,
        description: errorMessage(error, 'The Operation could not be started. Try again.'),
      });
    } finally {
      setStarting(false);
    }
  }

  const meta: MetaPart[] = [
    ...summaryParts(resource, liveDatabaseStates[resource.id]?.diskSizeGb, boundWorkloads, managed),
    ...(resource.region ? [{ key: 'region', node: resource.region }] : []),
    { key: 'time', node: <RelativeTime value={resource.updatedAt} prefix={isManaged ? 'Updated' : 'Synced'} /> },
  ];

  return (
    <li className="px-4 py-3 transition-colors hover:bg-muted/30 sm:px-5">
      {/* The dot sits in its own column so the name, meta line, and actions share one left edge. */}
      <div className="flex gap-2.5">
        <StatusDot tone={displayStatus.tone} className="mt-1.5" />

        <div className="flex min-w-0 flex-1 flex-col gap-x-6 gap-y-2.5 @2xl:flex-row @2xl:items-center">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 @4xl:flex-nowrap">
              {detailHref ? (
                <Link href={detailHref} title={nameTitle} className={NAME_LINK_CLASS}>
                  <SensitiveProjectText text={resource.name} projectId={target.projectId} interactive={false} />
                </Link>
              ) : (
                <span title={nameTitle} className={NAME_CLASS}><SensitiveProjectText text={resource.name} projectId={target.projectId} /></span>
              )}
              <OriginBadge origin={resource.origin} adopted={resource.adopted} />
              {/* Below the widest layout the status sits beside the name; above it, in its own column. */}
              <StatusBadge status={displayStatus} className="@4xl:hidden" />
            </div>
            <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs leading-[1.125rem] text-muted-foreground @4xl:mt-0.5">
              {meta.map((part, index) => (
                <span key={part.key} className={cn('min-w-0', part.key === 'bound' || part.key === 'alert' ? 'break-words' : part.key === 'target' ? 'break-all' : 'whitespace-nowrap')}>
                  {part.node}
                  {index < meta.length - 1 && (
                    <span aria-hidden="true" className="ml-1.5 text-muted-foreground/50">·</span>
                  )}
                </span>
              ))}
            </p>
          </div>

          <div className="hidden w-[8.5rem] shrink-0 @4xl:flex">
            <StatusBadge status={displayStatus} />
          </div>

          {/* A shared minimum width keeps the status column aligned across sections. */}
          <div className="flex flex-wrap items-center gap-1.5 @2xl:shrink-0 @2xl:flex-nowrap @2xl:justify-end @4xl:min-w-[11rem]">
            {resource.kind === 'service' && (
              <Link
                href={resourceDetailHref({ kind: 'service', origin: resource.origin, id: resource.id }, { tab: 'observability', environmentId: detailEnvId })}
                aria-label={`Logs for ${resource.name}`}
                className={cn(
                  'inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-2.5 font-medium text-foreground transition-colors hover:bg-muted',
                  ACTION_BUTTON,
                )}
              >
                <ScrollText className="size-3.5" aria-hidden="true" />
                Logs
              </Link>
            )}

            {resource.kind === 'job' && (
              resource.provisioned ? (
                <Link
                  href={resourceDetailHref({ kind: 'job', origin: resource.origin, id: resource.id }, { action: 'run', environmentId: detailEnvId })}
                  aria-label={`Run ${resource.name}`}
                  className={cn(
                    'inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-2.5 font-medium text-foreground transition-colors hover:bg-muted',
                    ACTION_BUTTON,
                  )}
                >
                  <Play className="size-3.5" aria-hidden="true" />
                  Run
                </Link>
              ) : (
                <Explained reason={notProvisioned}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className={ACTION_BUTTON}
                    disabled
                    title={notProvisioned ?? undefined}
                    aria-label={`Run ${resource.name}`}
                  >
                    <Play className="size-3.5" aria-hidden="true" />
                    Run
                  </Button>
                </Explained>
              )
            )}

            {contextual && ContextualIcon && (
              <Explained reason={contextualReason} id={reasonId}>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={ACTION_BUTTON}
                  disabled={!resource.provisioned || contextualBusy || stoppedReason !== null || contextualAccessReason !== null}
                  aria-busy={contextualBusy || undefined}
                  aria-describedby={contextualReason ? reasonId : undefined}
                  title={contextualReason ?? undefined}
                  aria-label={`${contextualLabel} ${resource.name}`}
                  onClick={onContextual}
                >
                  {contextualBusy
                    ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                    : <ContextualIcon className="size-3.5" aria-hidden="true" />}
                  {contextualLabel}
                </Button>
              </Explained>
            )}
            {contextual?.operationType === 'db_backup' && (
              <BackupConfirmDialog
                open={confirmingBackup}
                onOpenChange={setConfirmingBackup}
                databaseName={resource.name}
                onConfirm={runContextual}
              />
            )}

            {/* A binding to a Service or Job that no longer exists: one click opens the Edit sheet with it unticked. */}
            <RemoveBindingButton resource={resource} workloads={boundWorkloads} size="sm" />

            {/* An ownership change in flight needs attention, so its review stays visible. */}
            {activeOwnership && (isManaged ? resource.adopted : resource.kind === 'service') && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={ACTION_BUTTON}
                title={`Review active ownership ${activeOwnership.action} for ${resource.name}`}
                aria-label={`Review ownership change for ${resource.name}`}
                onClick={() => (isManaged ? openRelease(resource) : openAdopt(resource))}
              >
                {isManaged
                  ? <Unlink className="size-3.5" aria-hidden="true" />
                  : <Import className="size-3.5" aria-hidden="true" />}
                {ownershipActionLabel}
              </Button>
            )}

            <RowMenu
              resource={resource}
              detailHref={detailHref}
              canEdit={isManaged && !resource.adopted}
              canRelease={isManaged && Boolean(resource.adopted) && !activeOwnership}
              canAdopt={!isManaged && resource.kind === 'service' && !activeOwnership &&
                resource.region === target.defaultRegion}
              canDeleteExternal={!isManaged}
              structuralReason={structuralReason}
              deleteReason={deleteReason}
              releaseReason={structuralReason}
              onEdit={() => openForm(resource.kind, resource)}
              onDelete={() => askRemove(resource)}
              onRelease={() => openRelease(resource)}
              onAdopt={() => openAdopt(resource)}
            />
          </div>
        </div>
      </div>

      {resource.lastError && (
        <InlineAlert tone="danger" title="The last change failed" className="mt-3 ml-[1.125rem]">
          <p className="line-clamp-3 whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">
            {resource.lastError}
          </p>
          <Button
            type="button"
            variant="link"
            size="xs"
            className="mt-1 h-auto px-0 text-foreground underline decoration-foreground/30 hover:decoration-foreground"
            onClick={() => openActivity()}
          >
            View details
          </Button>
        </InlineAlert>
      )}
    </li>
  );
}

/** Matches `DropdownMenuItem` styling for the one item that is a link. */
const MENU_LINK_CLASS = cn(
  'flex cursor-default items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-[13px] text-popover-foreground outline-none select-none',
  'data-highlighted:bg-muted data-highlighted:text-foreground',
  "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground",
);

/**
 * The quieter row actions (Edit, Delete, ownership, GCP Console) live in one "⋯" menu
 * so each row shows at most a couple of labelled buttons. Disabled items keep their
 * reason visible as the menu label, because a disabled item cannot show a tooltip.
 */
function RowMenu({
  resource, detailHref, canEdit, canRelease, canAdopt, canDeleteExternal, structuralReason, deleteReason, releaseReason,
  onEdit, onDelete, onRelease, onAdopt,
}: {
  resource: WorkspaceResource;
  /** Null for a kind with no detail page (a schedule made outside Soldeck). */
  detailHref: string | null;
  canEdit: boolean;
  canRelease: boolean;
  canAdopt: boolean;
  /** Soldeck did not create it: Delete removes it from Google Cloud (after the dialog's confirmation). */
  canDeleteExternal: boolean;
  structuralReason: string | null;
  deleteReason: string | null;
  releaseReason: string | null;
  onEdit: () => void;
  onDelete: () => void;
  onRelease: () => void;
  onAdopt: () => void;
}) {
  const consoleHref = useConsoleHref();
  const hasStructural = canEdit || canRelease || canAdopt || canDeleteExternal;
  const reason = canRelease ? releaseReason
    : canEdit ? structuralReason ?? deleteReason
      : (canAdopt ? structuralReason : null) ?? (canDeleteExternal ? deleteReason : null);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={(
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground"
            aria-label={`More actions for ${resource.name}`}
          />
        )}
      >
        <MoreHorizontal className="size-4" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-60">
        {detailHref && (
          <MenuPrimitive.LinkItem closeOnClick className={MENU_LINK_CLASS} render={<Link href={detailHref} />}>
            <ArrowRight aria-hidden="true" />Open details
          </MenuPrimitive.LinkItem>
        )}
        {detailHref && (hasStructural || resource.consoleUrl) && <DropdownMenuSeparator />}
        {hasStructural && reason && (
          <DropdownMenuLabel className="flex items-start gap-1.5 pb-1.5 leading-snug">{reason}</DropdownMenuLabel>
        )}
        {canEdit && (
          <>
            <DropdownMenuItem disabled={structuralReason !== null} onClick={onEdit}>
              <Pencil aria-hidden="true" />Edit
            </DropdownMenuItem>
            <DropdownMenuItem variant="destructive" disabled={deleteReason !== null} onClick={onDelete}>
              <Trash2 className="text-destructive" aria-hidden="true" />{deleteActionLabel(resource.kind)}
            </DropdownMenuItem>
          </>
        )}
        {canRelease && (
          <DropdownMenuItem disabled={releaseReason !== null} onClick={onRelease}>
            <Unlink aria-hidden="true" />Release from Soldeck
          </DropdownMenuItem>
        )}
        {canAdopt && (
          <DropdownMenuItem disabled={structuralReason !== null} onClick={onAdopt}>
            <Import aria-hidden="true" />Adopt into Soldeck
          </DropdownMenuItem>
        )}
        {canDeleteExternal && (
          <DropdownMenuItem variant="destructive" disabled={deleteReason !== null} onClick={onDelete}>
            <Trash2 className="text-destructive" aria-hidden="true" />{deleteActionLabel(resource.kind)}
          </DropdownMenuItem>
        )}
        {hasStructural && resource.consoleUrl && <DropdownMenuSeparator />}
        {resource.consoleUrl && (
          <MenuPrimitive.LinkItem
            href={consoleHref(resource.consoleUrl)}
            target="_blank"
            rel="noreferrer"
            closeOnClick
            className={MENU_LINK_CLASS}
          >
            <ArrowUpRight aria-hidden="true" />Open in GCP Console
            <span className="sr-only"> (opens in a new tab)</span>
          </MenuPrimitive.LinkItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SkeletonRow({ wide }: { wide: boolean }) {
  return (
    <li className="flex items-center gap-4 px-4 py-3.5 sm:px-5" aria-hidden="true">
      <div className="min-w-0 flex-1">
        <div className={cn('h-3.5 max-w-full animate-pulse rounded-md bg-muted', wide ? 'w-44' : 'w-32')} />
        <div className={cn('mt-2.5 h-3 max-w-full animate-pulse rounded-md bg-muted', wide ? 'w-72' : 'w-56')} />
      </div>
      <div className="hidden h-[22px] w-16 animate-pulse rounded-full bg-muted sm:block" />
      <div className="h-7 w-20 animate-pulse rounded-2xl bg-muted" />
    </li>
  );
}

/* ------------------------------------------------------------------ */
/* Section                                                             */
/* ------------------------------------------------------------------ */

const EMPTY_COPY: Record<ResourceKind, string> = {
  service: 'A service is a long-running web workload on Cloud Run. Start one with Deploy at the top of the page.',
  job: 'A job runs to completion, on demand or on a schedule.',
  database: 'A database is managed PostgreSQL or MySQL on Cloud SQL that your services and jobs can connect to.',
  secret: 'A secret is a sensitive value given to services and jobs when they run.',
  bucket: 'A bucket stores files such as uploads and exports.',
  topic: 'A topic carries messages from services and jobs to others.',
  alert: 'An alert watches a service, job or database and emails you when something goes wrong.',
  schedule: 'No schedule made outside Soldeck starts a job in this environment. A job you create here has its own schedule.',
};

/** Text link that runs a sync from GCP; the header owns the real Sync button. */
export function SyncLink({ children = 'Sync now' }: { children?: ReactNode }) {
  const { sync, syncing } = useWorkspace();
  return (
    <button
      type="button"
      disabled={syncing}
      onClick={() => void sync()}
      className="rounded font-medium text-foreground underline decoration-foreground/30 underline-offset-2 transition-colors hover:decoration-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:no-underline disabled:opacity-60"
    >
      {syncing ? 'Syncing…' : children}
    </button>
  );
}

/**
 * Why creating a resource of this kind is blocked right now, or null: the environment lock first (known
 * at once), then the Google Cloud permission (which says "Checking…" until Google has answered).
 */
export function useCreateReason(kind: ResourceKind): string | null {
  const { locked, lockReason } = useWorkspace();
  const { gate } = useProjectAccess();
  // A schedule is never created here, so no permission is asked for it.
  return (locked ? (lockReason ?? 'Changes are paused.') : null) ?? (isManageableKind(kind) ? gate(CREATE_PERMISSION[kind]) : null);
}

/**
 * The one create action of a kind: "New …", disabled with a reason instead of hidden. Services have
 * none here: they start from Deploy, which the page header already shows.
 */
export function CreateKindAction({ kind, size = 'sm' }: { kind: ResourceKind; size?: 'sm' | 'xs' }) {
  const { openForm } = useWorkspace();
  const { label } = RESOURCE_KINDS[kind];
  const reason = useCreateReason(kind);
  // Soldeck lists schedules made outside it; it does not create one on its own.
  if (!isManageableKind(kind) || kind === 'service') return null;
  return (
    <GatedButton type="button" variant="outline" size={size} reason={reason} onClick={() => openForm(kind)}>
      <Plus className="size-3.5" aria-hidden="true" />
      New {label}
    </GatedButton>
  );
}

/**
 * One kind of resource on a tab: header, then rows or skeletons. A kind with no rows only renders
 * here when its filter chip is selected, as one short line; an environment with nothing at all
 * shows the Resources tab's single empty state instead.
 */
export function ResourceSection({ kind, all, visible, filtering, loading }: {
  kind: ResourceKind;
  /** Every resource of this kind, before filtering. */
  all: WorkspaceResource[];
  /** Resources of this kind that match the toolbar filter. */
  visible: WorkspaceResource[];
  filtering: boolean;
  /** True until resources (Soldeck's and linked existing ones) have loaded once. */
  loading: boolean;
}) {
  const { plural } = RESOURCE_KINDS[kind];
  const empty = !loading && all.length === 0;

  return (
    <section className="grid gap-3" aria-label={plural}>
      <SectionHeader
        title={plural}
        count={loading ? undefined : filtering ? visible.length : all.length}
        icon={<KindIcon kind={kind} className="text-muted-foreground" />}
        actions={loading || empty ? undefined : <CreateKindAction kind={kind} />}
      />

      {loading ? (
        <Panel className="overflow-hidden" aria-busy="true">
          <span className="sr-only" role="status">Loading {plural}</span>
          <ul className="divide-y divide-border">
            <SkeletonRow wide />
            <SkeletonRow wide={false} />
          </ul>
        </Panel>
      ) : empty ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-dashed border-border px-4 py-2.5 text-[13px] text-muted-foreground sm:px-5"
          data-kind-empty={kind}
        >
          <span>{isManageableKind(kind) ? `No ${plural} yet. ${EMPTY_COPY[kind]}` : EMPTY_COPY[kind]}</span>
          <CreateKindAction kind={kind} />
        </div>
      ) : visible.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-border px-4 py-3 text-[13px] text-muted-foreground sm:px-5">
          No {plural} match this filter.
        </p>
      ) : (
        <Panel className="@container overflow-hidden">
          <ul className="divide-y divide-border">
            {visible.map(resource => (
              <ResourceRow key={resource.key} resource={resource} />
            ))}
          </ul>
        </Panel>
      )}
    </section>
  );
}

/**
 * The whole environment has no resources: one short block with one set of create actions
 * (Deploy and the New resource menu), instead of five empty sections.
 */
export function EnvironmentEmptyState() {
  return (
    <EmptyState
      className="py-8"
      icon={<Plus size={18} aria-hidden="true" />}
      title="Nothing here yet"
      description={(
        <>
          Deploy a service, or add a database, bucket, secret, topic or alert. If some already exist in this GCP project,{' '}
          <SyncLink>sync</SyncLink> to show them here.
        </>
      )}
      action={(
        <div className="flex flex-wrap items-center justify-center gap-2" data-environment-empty="">
          <DeployButton size="sm" />
          <NewResourceMenu size="sm" variant="outline" />
        </div>
      )}
    />
  );
}

/* ------------------------------------------------------------------ */
/* Toolbar                                                             */
/* ------------------------------------------------------------------ */

export type OriginFilter = 'all' | ResourceOrigin;

const ORIGIN_OPTIONS: { value: OriginFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'managed', label: ORIGIN_LABELS.managed },
  { value: 'external', label: ORIGIN_LABELS.external },
];

/** Name filter and origin switch. Shown only when a tab has enough rows to need it. */
export function ResourceToolbar({ query, onQueryChange, origin, onOriginChange, counts, onClear }: {
  query: string;
  onQueryChange: (query: string) => void;
  origin: OriginFilter;
  onOriginChange: (origin: OriginFilter) => void;
  counts: Record<OriginFilter, number>;
  /** Present while a filter is applied. */
  onClear?: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <div className="relative w-full sm:w-64">
        <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <Input
          type="search"
          value={query}
          onChange={event => onQueryChange(event.target.value)}
          placeholder="Filter by name"
          aria-label="Filter resources by name"
          autoComplete="off"
          spellCheck={false}
          className="pl-8 text-[13px] md:text-[13px] [&::-webkit-search-cancel-button]:appearance-none"
        />
      </div>

      <div role="group" aria-label="Filter by origin" className="inline-flex items-center gap-0.5 rounded-xl border border-border bg-muted/60 p-0.5">
        {ORIGIN_OPTIONS.map(option => {
          const selected = origin === option.value;
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={selected}
              onClick={() => onOriginChange(option.value)}
              className={cn(
                'inline-flex h-6 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
                selected
                  ? 'bg-card text-foreground shadow-sm ring-1 ring-border'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {option.label}
              <span className={cn('font-mono text-[11px] tabular-nums', selected ? 'text-muted-foreground' : 'text-muted-foreground/70')}>
                {counts[option.value]}
              </span>
            </button>
          );
        })}
      </div>

      {onClear && (
        <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" onClick={onClear}>
          <X className="size-3.5" aria-hidden="true" />
          Clear filter
        </Button>
      )}
    </div>
  );
}
