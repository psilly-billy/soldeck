/**
 * Words and links for "Waiting for <change> to finish in <project>.".
 *
 * The database layer says what is running (`RunningChange`); this module turns it into the plain
 * description and the place in Soldeck where that change is shown. The API layer uses it to build
 * the `waiting_for_change` answer; the page shows the answer as sent.
 *
 * Pure module: no React, no fetching, no Node APIs.
 */
import {
  WAITING_FOR_CHANGE_CODE, waitingForChangeSentence,
  type RunningChange, type WaitingForChange, type WaitingForChangeBody, type WaitingForChangeError,
} from '../../../../packages/core/src/waiting-for-change';
import { activityHref, operationTitle } from './activity';
import { inspectHref, isValidInspectId, type InspectTarget } from './inspect-url';
import { projectHref, workspaceHref } from './workspace-urls';

const RESOURCE_NOUNS: Readonly<Record<string, string>> = {
  service: 'service', job: 'job', database: 'database', secret: 'secret', bucket: 'bucket', schedule: 'schedule', topic: 'topic', alert: 'alert',
};

/** "the change that adds the database orders-db", "a deploy of web", "the teardown of staging". */
export function runningChangeLabel(running: RunningChange): string {
  const name = running.resourceName?.trim() || null;
  switch (running.kind) {
    case 'change': {
      if (!name) return 'a resource change';
      const verb = running.action === 'remove' ? 'removes' : running.action === 'add' ? 'adds' : 'updates';
      const noun = RESOURCE_NOUNS[running.resourceType ?? ''] ?? 'resource';
      return `the change that ${verb} the ${noun} ${name}`;
    }
    case 'teardown':
      return running.environmentName ? `the teardown of ${running.environmentName}` : 'an environment teardown';
    case 'deployment':
      return name ? `a deploy of ${name}` : 'a deploy';
    case 'operation': {
      const title = operationTitle(running.operationType);
      if (title === 'Operation') return name ? `an operation on ${name}` : 'an operation';
      return name ? `"${title}" on ${name}` : `"${title}"`;
    }
    case 'ownership':
      if (!name) return 'an ownership change';
      return running.action === 'release' ? `the change that releases ${name}` : `the change that adds ${name} from Google Cloud`;
    case 'application_deletion':
      return name ? `the deletion of the application ${name}` : 'the deletion of an application';
    case 'access_change':
      return 'an access change';
    default:
      return 'another change';
  }
}

/** Where the running change is shown: its entry in Activity (or the Deployments / Access tab). */
export function runningChangeHref(running: RunningChange): string {
  if (running.kind === 'access_change') return projectHref(running.cloudTargetId, { tab: 'access' });
  const base = running.environmentId
    ? workspaceHref(running.cloudTargetId, running.environmentId, { tab: running.kind === 'deployment' ? 'deployments' : 'activity' })
    : activityHref();
  const candidates: InspectTarget[] = [];
  if (running.kind === 'operation' || running.kind === 'deployment') candidates.push({ kind: running.kind, id: running.id });
  if (running.auditEntryId) candidates.push({ kind: 'activity', id: running.auditEntryId });
  const target = candidates.find(candidate => isValidInspectId(candidate.kind, candidate.id));
  return target ? inspectHref(base, target) : base;
}

/** The body of the HTTP 409 `waiting_for_change` answer for an error from the database layer. */
export function waitingForChangeBody(error: Pick<WaitingForChangeError, 'project' | 'running' | 'retryAfterSeconds'>): WaitingForChangeBody {
  const projectName = error.project?.displayName || error.project?.projectId || '';
  const waitingFor: WaitingForChange | null = error.running ? {
    kind: error.running.kind, id: error.running.id, label: runningChangeLabel(error.running),
    href: runningChangeHref(error.running), projectName,
  } : null;
  return {
    error: waitingForChangeSentence(waitingFor?.label, projectName),
    code: WAITING_FOR_CHANGE_CODE, retryAfterSeconds: error.retryAfterSeconds, projectName, waitingFor,
  };
}
