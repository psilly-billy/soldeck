/**
 * The model behind the one inspector side sheet. Operations, Deployments and activity entries all
 * map to the same `InspectorView`, which the sheet renders top to bottom:
 * plain-language title → who and when → status (the shared `StatusBadge` vocabulary) → for
 * failures, the cause and a next step → links to what was affected → "Technical details" (raw ids,
 * API detail, sanitized parameters, logs and stages).
 *
 * Pure module: no React, no fetching.
 */
import { ACTIVE_DEPLOYMENT_STATES } from './active-states';
import {
  sanitizeAuditDetails, type AuditLogEntry, type Deployment, type OperationRecord, type OperationStatus, type StartedBy,
} from '@soldeck/core';
import { deploymentWasStaged, rolloutReasonLabel } from '../components/services/deployment-outcome';
import {
  actionOutcome, auditEntryLinks, isDeletedEnvironment, missingTargetsFromKeys, operationTitle, projectLabel, scopeHref, toneForOutcome, type ActivityEvent,
} from './activity';
import { auditActionLabel, auditOutcomeLabel } from './audit-labels';
import { describeFailure, type FailureCause, type FailureLink } from './failure-causes';
import { plainMessage } from './plain-messages';
import { recordedImageReference, upstreamImageOf } from './image-reference';
import { inspectHref, type InspectKind } from './inspect-url';
import { makeStatus, statusFromDeployment, type ResourceStatus, type StatusState } from './status';
import {
  legacyEnvironmentHref, resourceDetailHref, workspaceHref, type ResourceDetailKind,
} from './workspace-urls';

/** `removed`: the page is gone; show the label as plain text with "(removed)", never a link. */
export type InspectorLink = FailureLink & { removed?: 'removed' | 'disconnected' };

export interface InspectorFact {
  label: string;
  value: string;
}

export interface InspectorTechnical {
  facts: InspectorFact[];
  /** Sanitized structured data, shown as JSON. */
  data: { label: string; value: unknown }[];
  /** Raw log text, newest last. */
  logs: { label: string; text: string }[];
}

export interface InspectorView {
  kind: InspectKind;
  /** Plain-language headline of what happened. */
  title: string;
  /** Who started it, when known, as recorded. */
  actor: string | null;
  /** Who started it: a signed-in user, a scheduled sync, a GitHub push, or Soldeck itself. */
  startedBy: StartedBy | null;
  /** When it started or was recorded (ISO). */
  occurredAt: string | null;
  /** When it finished (ISO), when it has. */
  completedAt: string | null;
  status: ResourceStatus;
  /** One plain sentence under the status, for example why a Deployment is staged. */
  summary: string | null;
  /** The cause and next step, for failures only. */
  failure: (FailureCause & { message: string }) | null;
  /** A follow-up that is not a failure, for example "Promote it". */
  nextAction: InspectorLink | null;
  /** The affected resource, environment and project. */
  links: InspectorLink[];
  technical: InspectorTechnical;
}

/* ------------------------------------------------------------------ */
/* Status                                                              */
/* ------------------------------------------------------------------ */

/** A status in the shared badge vocabulary, labelled with the event's own word ("Succeeded", "Queued"). */
function eventStatus(state: StatusState, label: string, explanation?: string): ResourceStatus {
  const base = makeStatus(state, explanation);
  return { ...base, label };
}

const OPERATION_STATUS: Record<OperationStatus, { state: StatusState; label: string; explanation: string }> = {
  awaiting_confirmation: { state: 'needs_attention', label: 'Awaiting approval', explanation: 'Waiting for someone to confirm it before it runs.' },
  queued: { state: 'updating', label: 'Queued', explanation: 'Waiting to start.' },
  running: { state: 'updating', label: 'Running', explanation: 'Running now.' },
  succeeded: { state: 'healthy', label: 'Succeeded', explanation: 'Finished successfully.' },
  failed: { state: 'failed', label: 'Failed', explanation: 'Did not finish.' },
};

export function statusFromOperation(status: OperationStatus | string): ResourceStatus {
  const known = OPERATION_STATUS[status as OperationStatus];
  return known ? eventStatus(known.state, known.label, known.explanation) : makeStatus('unknown');
}

const OUTCOME_STATE: Record<string, StatusState> = {
  cancelled: 'cancelled',
  canceled: 'cancelled',
  rolled_back: 'rolled_back',
  superseded: 'superseded',
  removed: 'removed',
  destroyed: 'removed',
};

/** The outcome of an activity entry ("Succeeded", "Failed", "Awaiting approval") in the shared badge. */
export function statusFromEventOutcome(outcome: string | null | undefined): ResourceStatus {
  const key = (outcome ?? '').trim().toLowerCase();
  const label = auditOutcomeLabel(key);
  const explicit = OUTCOME_STATE[key];
  if (explicit) return eventStatus(explicit, label);
  switch (toneForOutcome(key)) {
    case 'success': return eventStatus('healthy', label, 'Finished successfully.');
    case 'danger': return eventStatus('failed', label, 'Did not finish.');
    case 'warning': return eventStatus('needs_attention', label, 'Needs review or action.');
    case 'progress': return eventStatus('updating', label, 'In progress.');
    default: return eventStatus('unknown', label, 'Recorded.');
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function fact(label: string, value: unknown): InspectorFact | null {
  if (value === null || value === undefined || value === '') return null;
  return { label, value: String(value) };
}

function facts(...items: (InspectorFact | null)[]): InspectorFact[] {
  return items.filter((item): item is InspectorFact => item !== null);
}

function hasData(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as object).length > 0;
  return true;
}

export function operationResourceKind(type: OperationRecord['operationType'] | string): ResourceDetailKind | null {
  if (type === 'job_run') return 'job';
  if (type.startsWith('db_')) return 'database';
  if (type.startsWith('bucket_')) return 'bucket';
  if (type === 'external_secret_rotate') return 'secret';
  if (type.startsWith('service_') || type === 'external_revision_rollback') return 'service';
  return null;
}

/** Where an Operation is listed, as a link that reopens it in the inspector. */
export function operationInspectHref(operation: Pick<OperationRecord, 'id' | 'cloudTargetId' | 'environmentId'>): string | null {
  const base = scopeHref(operation.cloudTargetId, operation.environmentId, { tab: 'activity' });
  return base ? inspectHref(base, { kind: 'operation', id: operation.id }) : null;
}

/** The environment's Deployments tab with this Deployment open in the inspector. */
export function deploymentInspectHref(deployment: Pick<Deployment, 'id' | 'environmentId'>, cloudTargetId?: string | null): string {
  const base = cloudTargetId
    ? workspaceHref(cloudTargetId, deployment.environmentId, { tab: 'deployments' })
    : legacyEnvironmentHref(deployment.environmentId, { tab: 'deployments' });
  return inspectHref(base, { kind: 'deployment', id: deployment.id });
}

/* ------------------------------------------------------------------ */
/* Operation                                                           */
/* ------------------------------------------------------------------ */

export interface OperationViewContext {
  /** Who started it, from the activity row that opened it. */
  actor?: string | null;
  /** From the activity row, for Operations recorded before Soldeck stored who started them. */
  startedBy?: StartedBy | null;
  /** GCP project ID, for console links. */
  projectId?: string | null;
  /** Link targets the server found gone (`ActivityEvent.removedTargets` of the row that opened it). */
  removedTargets?: readonly string[] | null;
}

export function operationView(operation: OperationRecord, context: OperationViewContext = {}): InspectorView {
  const kind = operationResourceKind(operation.operationType);
  const resourceHref = kind && operation.resourceId
    ? resourceDetailHref({ kind, origin: operation.ownership, id: operation.resourceId }, { environmentId: operation.environmentId })
    : null;
  const links: InspectorLink[] = [];
  const resourceGone = Boolean(kind && operation.resourceId && missingTargetsFromKeys(context.removedTargets)
    .has(`resource:${kind}:${operation.ownership}:${operation.resourceId}`));
  if (resourceGone) links.push({ label: operation.resourceName, href: '', removed: 'removed' });
  else if (resourceHref) links.push({ label: `Open ${operation.resourceName}`, href: resourceHref });
  if (operation.environmentId && operation.cloudTargetId) {
    links.push({
      label: `Environment ${operation.targetEnvironmentName ?? ''}`.trim(),
      href: workspaceHref(operation.cloudTargetId, operation.environmentId),
    });
  } else if (operation.cloudTargetId) {
    links.push({ label: 'Project', href: workspaceHref(operation.cloudTargetId) });
  }
  const status = statusFromOperation(operation.status);
  const failed = operation.status === 'failed';
  const message = plainMessage(operation.errorMessage) ?? '';
  const failure = failed
    ? {
      ...describeFailure(message, {
        cloudTargetId: operation.cloudTargetId, environmentId: operation.environmentId, projectId: context.projectId, resourceHref,
        logsHref: resourceHref && kind === 'service' && operation.resourceId
          ? resourceDetailHref({ kind, origin: operation.ownership, id: operation.resourceId },
            { environmentId: operation.environmentId, tab: 'observability' })
          : null,
      }),
      message,
    }
    : null;
  const pointInTime = text(operation.parameters?.pointInTime);
  const summary = operation.status === 'awaiting_confirmation'
    ? 'This change is in a protected environment, so it waits for your confirmation before it runs.'
    : null;
  const data: InspectorTechnical['data'] = [];
  const parameters = sanitizeAuditDetails(operation.parameters);
  if (hasData(parameters)) data.push({ label: 'Parameters', value: parameters });
  const result = operation.result ? sanitizeAuditDetails(operation.result) : null;
  if (hasData(result)) data.push({ label: 'Result', value: result });
  const logs: InspectorTechnical['logs'] = [];
  if (operation.previewSummary && operation.status !== 'awaiting_confirmation') {
    logs.push({ label: 'Impact preview', text: operation.previewSummary });
  }
  logs.push({ label: 'Execution logs', text: operation.logs.length ? operation.logs.join('\n') : 'No logs captured yet.' });
  return {
    kind: 'operation',
    title: `${operationTitle(operation.operationType)} ${operation.resourceName}`.trim(),
    actor: context.actor ?? null,
    startedBy: operation.startedBy ?? context.startedBy ?? null,
    occurredAt: operation.createdAt,
    completedAt: operation.completedAt,
    status,
    summary,
    failure,
    nextAction: null,
    links,
    technical: {
      facts: facts(
        fact('Operation ID', operation.id),
        fact('Operation type', operation.operationType),
        fact('Origin', operation.ownership),
        fact('Resource ID', operation.resourceId),
        fact('Project record ID', operation.cloudTargetId),
        fact('Environment ID', operation.environmentId),
        fact('Point in time (UTC)', pointInTime),
        fact('Exit code', operation.exitCode),
        fact('Confirmed at', operation.confirmedAt),
        fact('Completed at', operation.completedAt),
        fact('Provider state', operation.reconciliation?.state),
        fact('Provider message', operation.reconciliation?.message),
        fact('Error message', operation.errorMessage),
      ),
      data,
      logs,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Deployment                                                          */
/* ------------------------------------------------------------------ */

export interface DeploymentViewContext {
  /** Name and kind of the Service or Job, when known. */
  resource?: { name: string; kind: 'service' | 'job' | null } | null;
  /** False when the Service or Job has been removed. */
  resourceExists?: boolean;
  /** True when a newer live Deployment replaced this one. */
  superseded?: boolean;
  /** True when this staged Deployment's revision now serves traffic (it was promoted). */
  serving?: boolean;
  /** Soldeck project record id, for workspace links. */
  cloudTargetId?: string | null;
  environmentName?: string | null;
  projectId?: string | null;
  /** Link targets the server found gone (`ActivityEvent.removedTargets` of the row that opened it). */
  removedTargets?: readonly string[] | null;
}


export function isDeploymentInFlight(deployment: Pick<Deployment, 'status'>): boolean {
  return ACTIVE_DEPLOYMENT_STATES.has(deployment.status);
}

function failedPhase(deployment: Deployment): 'build' | 'migration' | 'rollout' | null {
  if (deployment.status !== 'failed') return null;
  if (deployment.rolloutSubmitted || deployment.rolloutLogs?.trim()) return 'rollout';
  if (deployment.migrationSubmitted || deployment.migrationLogs?.trim()) return 'migration';
  if (deployment.buildSubmitted || deployment.buildLogs?.trim()) return 'build';
  return null;
}

export function deploymentView(deployment: Deployment, context: DeploymentViewContext = {}): InspectorView {
  const staged = deploymentWasStaged(deployment);
  const status = statusFromDeployment(deployment, {
    resourceExists: context.resourceExists,
    superseded: context.superseded,
    staged,
    serving: context.serving,
  });
  const kind = context.resource?.kind ?? 'service';
  const name = context.resource?.name ?? deployment.resourceName ?? null;
  const resourceHref = context.resourceExists === false
    ? null
    : resourceDetailHref({ kind, origin: 'managed', id: deployment.managedResourceId });
  const imageReference = recordedImageReference(deployment);
  const source = deployment.commitSha ? `commit ${deployment.commitSha.slice(0, 7)}`
    : imageReference ? `image ${imageReference}` : 'a container image';
  const title = name ? `Deploy ${name} from ${source}` : `Deploy from ${source}`;
  const links: InspectorLink[] = [];
  const resourceGone = missingTargetsFromKeys(context.removedTargets).has(`resource:*:managed:${deployment.managedResourceId}`);
  if (resourceGone) links.push({ label: name ?? (kind === 'job' ? 'Job' : 'Service'), href: '', removed: 'removed' });
  else if (resourceHref) links.push({ label: name ? `Open ${name}` : `Open the ${kind === 'job' ? 'Job' : 'Service'}`, href: resourceHref });
  const deploymentsHref = context.cloudTargetId
    ? workspaceHref(context.cloudTargetId, deployment.environmentId, { tab: 'deployments' })
    : legacyEnvironmentHref(deployment.environmentId, { tab: 'deployments' });
  links.push({ label: `Deployments in ${context.environmentName ?? 'this environment'}`, href: deploymentsHref });

  const phase = failedPhase(deployment);
  const message = plainMessage(deployment.errorMessage) ?? '';
  const failure = deployment.status === 'failed'
    ? {
      ...describeFailure(message, {
        cloudTargetId: context.cloudTargetId, environmentId: deployment.environmentId, projectId: context.projectId,
        phase: phase === 'rollout' ? null : phase, resourceHref,
        logsHref: resourceHref && kind === 'service'
          ? resourceDetailHref({ kind, origin: 'managed', id: deployment.managedResourceId }, { tab: 'observability' }) : null,
      }),
      message,
    }
    : null;

  let summary: string | null = null;
  let nextAction: InspectorLink | null = null;
  if (context.resourceExists === false && deployment.status === 'succeeded') {
    // A removed Service or Job has no revision left to promote; do not describe it as staged.
    summary = `The ${kind === 'job' ? 'Job' : 'Service'} this deployment targeted has since been removed.`;
  } else if (staged && context.serving) {
    summary = 'The new revision was staged at 0% traffic and has since been promoted: it is serving traffic.';
  } else if (staged && context.superseded) {
    // A newer deployment went live first: there is nothing left to promote.
    summary = 'This revision was staged at 0% traffic and never promoted. A newer deployment is live now.';
  } else if (staged) {
    const reason = deployment.rolloutReason ? rolloutReasonLabel[deployment.rolloutReason] : null;
    summary = `The new revision is staged at 0% traffic. ${reason ?? 'Promote it to serve live traffic.'}`;
    if (resourceHref && kind === 'service') {
      nextAction = { label: 'Promote it on the Service page', href: resourceDetailHref({ kind: 'service', origin: 'managed', id: deployment.managedResourceId }, { tab: 'deployments' }) };
    }
  } else if (deployment.status === 'rolled_back') {
    summary = 'Traffic was moved back to an earlier revision after this deployment.';
  } else if (isDeploymentInFlight(deployment)) {
    summary = status.explanation;
  }

  const logs: InspectorTechnical['logs'] = [
    { label: 'Build output', text: deployment.buildLogs ?? '' },
    { label: 'Migration output', text: deployment.migrationLogs ?? '' },
    { label: 'Rollout output', text: deployment.rolloutLogs ?? '' },
  ].filter(entry => entry.text.trim() !== '');
  const data: InspectorTechnical['data'] = [];
  if (deployment.baselineTraffic?.length) data.push({ label: 'Traffic before this deployment', value: deployment.baselineTraffic });

  return {
    kind: 'deployment',
    title,
    actor: deployment.actor || null,
    startedBy: deployment.startedBy ?? null,
    occurredAt: deployment.createdAt,
    completedAt: deployment.completedAt,
    status,
    summary,
    failure,
    nextAction,
    links,
    technical: {
      facts: facts(
        fact('Deployment ID', deployment.id),
        fact(kind === 'job' ? 'Job ID' : 'Service ID', deployment.managedResourceId),
        fact('Environment ID', deployment.environmentId),
        fact('Commit', deployment.commitSha),
        fact('Image', deployment.image ? upstreamImageOf(deployment.image) : deployment.image),
        // A ghcr.io or quay.io image: the path in the project's remote repository that Cloud Run pulled, as the Cloud Console shows it.
        fact('Pulled through Artifact Registry as', deployment.image && upstreamImageOf(deployment.image) !== deployment.image ? deployment.image : null),
        fact('Image as requested', imageReference),
        fact('Revision', deployment.revisionName),
        fact('Cloud Build ID', deployment.buildId),
        fact('Build strategy', deployment.buildStrategy),
        fact('Migration Job ID', deployment.migrationJobId),
        fact('Rollout mode', deployment.mode),
        fact('Rollout outcome', deployment.rolloutOutcome),
        fact('Rollout reason', deployment.rolloutReason),
        fact('Raw status', deployment.status),
        fact('Error message', deployment.errorMessage),
      ),
      data,
      logs,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Activity entry                                                      */
/* ------------------------------------------------------------------ */

function entryErrorMessage(entries: readonly AuditLogEntry[]): string {
  for (const entry of entries) {
    const details = entry.details ?? {};
    const message = text(details.errorMessage) ?? text(details.error) ?? text(details.failureReason) ?? text(details.reason) ?? text(details.message);
    if (message) return plainMessage(message);
    // A failed connection check records its plain-words reasons as `diagnostics`.
    const diagnostics = Array.isArray(details.diagnostics) ? details.diagnostics.filter(item => typeof item === 'string') : [];
    if (diagnostics.length) return diagnostics.join(' ');
  }
  return '';
}

/**
 * One activity event (several audit entries merged, or one entry). `entry` is the freshly loaded
 * entry to show under Technical details; it defaults to the newest one in the event.
 */
export function activityView(event: ActivityEvent, entry: AuditLogEntry | null = event.entries[0] ?? null): InspectorView {
  // A proposal waiting for the person is not "Succeeded" (see `actionOutcome`).
  const recorded = actionOutcome(event);
  const status = recorded ? eventStatus('unknown', recorded.label, 'Left for you to use or dismiss. It changes nothing by itself.') : statusFromEventOutcome(event.outcome);
  const failed = status.state === 'failed';
  const shown = entry ?? event.entries[0] ?? null;
  const message = failed ? entryErrorMessage(shown ? [shown, ...event.entries] : event.entries) : '';
  const environmentId = event.environment && !event.environment.deleted ? event.environment.id : null;
  const failure = failed
    ? {
      ...describeFailure(message, {
        cloudTargetId: event.project?.cloudTargetId, environmentId, projectId: event.project?.projectId, resourceHref: event.resourceHref,
      }),
      message,
    }
    : null;

  const links: InspectorLink[] = [];
  const seen = new Set<string>();
  const add = (link: InspectorLink | null) => {
    const key = link?.removed ? `removed:${link.label}` : link?.href;
    if (!link || !key || seen.has(key)) return;
    seen.add(key);
    links.push(link);
  };
  // Targets the server found gone, for the event and for the entry loaded on its own.
  const missing = missingTargetsFromKeys([
    ...(event.removedTargets ?? []),
    ...(((shown as (AuditLogEntry & { removedTargets?: string[] }) | null)?.removedTargets) ?? []),
  ]);
  if (event.resourceHref) add({ label: event.subject ? `Open ${event.subject}` : 'Open the related page', href: event.resourceHref });
  else if (event.resourceRemoved) add({ label: event.subject ?? 'The related page', href: '', removed: 'removed' });
  if (shown) for (const link of auditEntryLinks(shown, missing)) add(link);
  else if (event.href) {
    const scope = [projectLabel(event.project), event.environment?.name].filter(Boolean).join(' / ');
    add({ label: scope || 'Open the workspace', href: event.href });
  } else if (event.hrefRemoved) {
    const scope = [projectLabel(event.project), event.environment?.name].filter(Boolean).join(' / ');
    if (scope) add({ label: scope, href: '', removed: event.hrefRemoved });
  }

  const envDeleted = shown ? isDeletedEnvironment(shown) : Boolean(event.environment?.deleted);
  // A change the person saved from an AI agent's proposal says whose proposal it was.
  const proposal = event.entries.find(item => item.action === 'agent_proposal_used')?.details;
  const data: InspectorTechnical['data'] = [];
  if (shown) data.push({ label: 'Details', value: shown.details ?? {} });
  return {
    kind: 'activity',
    title: `${event.title}${event.subject ? ` ${event.subject}` : ''}`,
    actor: event.actor || null,
    startedBy: event.startedBy ?? null,
    occurredAt: event.occurredAt,
    completedAt: null,
    status,
    summary: envDeleted ? 'The environment this happened in has since been deleted.'
      // Where a service's traffic went after a change gave it a new revision, in one sentence.
      : shown?.action === 'structural_service_traffic' && typeof shown.details?.summary === 'string' ? shown.details.summary
      : proposal ? `Made from a proposal by AI agent ${String(proposal.agentName)} for ${typeof proposal.apiName === 'string' ? `API ${proposal.apiName}` : `service ${String(proposal.serviceName)}`}.`
      // A key Soldeck registered in an agent tool itself names the tool.
      : shown?.action === 'agent_key_created' && typeof shown.details?.setUpIn === 'string' ? `Set up in ${shown.details.setUpIn} by Soldeck.`
      : null,
    failure,
    nextAction: null,
    links,
    technical: {
      facts: facts(
        fact('Log entry ID', shown?.id),
        fact('Action', shown?.action ?? event.action),
        fact('Action label', shown ? auditActionLabel(shown.action) : null),
        fact('Outcome', shown?.outcome ?? event.outcome),
        fact('Project record ID', event.project?.cloudTargetId),
        fact('GCP project ID', event.project?.projectId),
        fact('Environment ID', event.environment?.id),
        fact('Operation ID', event.operationId),
        fact('Deployment ID', event.deploymentId),
        fact('Change ID', event.changeId),
        fact('Teardown ID', event.teardownId),
        fact('Error message', message || null),
      ),
      data,
      logs: [],
    },
  };
}

/* ------------------------------------------------------------------ */
/* Not found                                                           */
/* ------------------------------------------------------------------ */

const KIND_NOUN: Record<InspectKind, string> = {
  operation: 'operation',
  deployment: 'deployment',
  activity: 'activity entry',
};

/** Text for an id that is malformed, unknown, or not available. */
export function inspectorNotFound(kind: InspectKind | null): { title: string; description: string } {
  const noun = kind ? KIND_NOUN[kind] : 'item';
  return {
    title: `This ${noun} was not found`,
    description: `The link may be wrong or out of date, or this ${noun} is no longer available.`,
  };
}

/** The sheet title while loading, before the record arrives. */
export function inspectorLoadingTitle(kind: InspectKind | null): string {
  if (kind === 'operation') return 'Operation';
  if (kind === 'deployment') return 'Deployment';
  return 'Activity';
}
