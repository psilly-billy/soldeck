/**
 * "Waiting for <change> to finish in <project>."
 *
 * One change at a time per project is a data-integrity guard: a running change keeps the project
 * row locked or holds a lease in the database, and a second action on the same project has to wait
 * for it. The server never waits silently. When the row is busy it answers HTTP 409 with
 * `code: waiting_for_change`, having changed nothing, and the page shows the sentence, links to
 * the running change and sends the same request again until it gets through or the user stops.
 *
 * This is not an overridable warning: there is nothing to confirm and no way to skip the queue.
 *
 * Pure module: no database, no React.
 */

/** `code` of the answer, in API bodies and on the error class. */
export const WAITING_FOR_CHANGE_CODE = 'waiting_for_change';
/** HTTP status of the answer. */
export const WAITING_FOR_CHANGE_STATUS = 409;
/** How long the page waits before it sends the same request again. */
export const WAITING_FOR_CHANGE_RETRY_SECONDS = 3;

export const RUNNING_CHANGE_KINDS = [
  /** A structural change (add, change or remove a resource). */
  'change',
  'teardown',
  'deployment',
  'operation',
  /** Taking over or releasing a resource (ownership change). */
  'ownership',
  'application_deletion',
  /** An access (IAM) change of the project that is being written. */
  'access_change',
] as const;
export type RunningChangeKind = (typeof RUNNING_CHANGE_KINDS)[number];

/** What is known about the change that holds the project, as read from the database. */
export interface RunningChange {
  kind: RunningChangeKind;
  id: string;
  /** Soldeck id of the connected project (`cloud_targets.id`) the change runs in. */
  cloudTargetId: string;
  environmentId: string | null;
  environmentName: string | null;
  /** `change`: add / change / remove. `ownership`: adopt / release. */
  action: string | null;
  /** service, job, database, secret, bucket… */
  resourceType: string | null;
  resourceName: string | null;
  /** `operation` only (`db_backup`, `bucket_delete`…). */
  operationType: string | null;
  /** The newest Activity entry of the change, when it has one (for the link). */
  auditEntryId: string | null;
}

/** The project the request waits in. */
export interface WaitingProject {
  cloudTargetId: string;
  /** The GCP project ID. */
  projectId: string;
  /** The name the project has in Soldeck. */
  displayName: string;
}

/** `waitingFor` of the API answer. `null` when the row is busy but no running change was found. */
export interface WaitingForChange {
  kind: RunningChangeKind;
  id: string;
  /** Plain description: "the change that adds the database orders-db", "a deploy of web". */
  label: string;
  /** Where the running change is shown. */
  href: string;
  /** Kept here too, so the object stands on its own. */
  projectName: string;
}

export interface WaitingForChangeBody {
  /** The full sentence, for clients that show `error` as is. */
  error: string;
  code: typeof WAITING_FOR_CHANGE_CODE;
  retryAfterSeconds: number;
  /** The project's name, also when no running change was found. */
  projectName: string;
  waitingFor: WaitingForChange | null;
}

/** The one sentence. Without a known change: "Waiting for another change to finish in <project>." */
export function waitingForChangeSentence(label: string | null | undefined, projectName: string | null | undefined): string {
  return `Waiting for ${label?.trim() || 'another change'} to finish in ${projectName?.trim() || 'this project'}.`;
}

/**
 * Thrown by the database layer when a request would have to wait for a running change. The
 * transaction was rolled back first: nothing has been changed.
 */
export class WaitingForChangeError extends Error {
  readonly code = WAITING_FOR_CHANGE_CODE;
  readonly status = WAITING_FOR_CHANGE_STATUS;
  readonly retryAfterSeconds: number;
  readonly project: WaitingProject | null;
  readonly running: RunningChange | null;

  constructor(project: WaitingProject | null, running: RunningChange | null, retryAfterSeconds = WAITING_FOR_CHANGE_RETRY_SECONDS) {
    super(waitingForChangeSentence(null, project?.displayName));
    this.name = 'WaitingForChangeError';
    this.project = project;
    this.running = running;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Matches on shape, not class, so an error that crossed module copies still matches. */
export function isWaitingForChangeError(error: unknown): error is WaitingForChangeError {
  return typeof error === 'object' && error !== null &&
    (error as { code?: unknown }).code === WAITING_FOR_CHANGE_CODE &&
    'running' in error && 'project' in error;
}

/** Reads `waitingFor` and friends from a parsed API body. `null` when the body is not this answer. */
export function parseWaitingForChangeBody(body: unknown): WaitingForChangeBody | null {
  if (!body || typeof body !== 'object' || (body as { code?: unknown }).code !== WAITING_FOR_CHANGE_CODE) return null;
  const raw = body as Record<string, unknown>;
  const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null;
  const seconds = Number(raw.retryAfterSeconds);
  const retryAfterSeconds = Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.max(seconds, 0.05), 60) : WAITING_FOR_CHANGE_RETRY_SECONDS;
  const projectName = text(raw.projectName) ?? text((raw.waitingFor as Record<string, unknown> | null)?.projectName) ?? '';
  let waitingFor: WaitingForChange | null = null;
  const candidate = raw.waitingFor as Record<string, unknown> | null | undefined;
  if (candidate && typeof candidate === 'object') {
    const label = text(candidate.label);
    const href = text(candidate.href);
    const kind = text(candidate.kind);
    // Only links inside Soldeck are followed.
    if (label && href && href.startsWith('/') && !href.startsWith('//') &&
        kind && (RUNNING_CHANGE_KINDS as readonly string[]).includes(kind)) {
      waitingFor = { kind: kind as RunningChangeKind, id: text(candidate.id) ?? '', label, href, projectName };
    }
  }
  return {
    error: text(raw.error) ?? waitingForChangeSentence(waitingFor?.label, projectName),
    code: WAITING_FOR_CHANGE_CODE, retryAfterSeconds, projectName, waitingFor,
  };
}
