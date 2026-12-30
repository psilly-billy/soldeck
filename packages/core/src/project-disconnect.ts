/**
 * Disconnecting a project: Soldeck stops managing it, and nothing changes in Google Cloud.
 *
 * While Soldeck still manages resources in the project (in any environment), or changes there are
 * still running or waiting, those resources keep running and keep costing money after the
 * disconnect, and nobody watches them from Soldeck any more. So the server refuses such a
 * disconnect unless the request names the project it disconnects (`confirmProjectId`, the project
 * ID typed by the user). It is a confirmation, not a ban: a request that names the project is
 * always accepted. A project with nothing managed in it disconnects without one.
 *
 * This file is pure: what the browser, the API and the database layer share.
 */

/** `code` of the refusal that asks for the confirmation. */
export const DISCONNECT_CONFIRMATION_CODE = 'disconnect_confirmation_required';

/** One kind of resource Soldeck manages in the project, and how many. */
export interface ManagedResourceCount {
  /** `service`, `job`, `database`, `secret`, `bucket`. */
  resourceType: string;
  count: number;
}

/** What stays behind in Google Cloud when the project is disconnected. */
export interface ProjectDisconnectPreview {
  cloudTargetId: string;
  projectId: string;
  displayName: string;
  /** Resources Soldeck manages in the project, by kind, over every environment. */
  managed: ManagedResourceCount[];
  /** Changes that are still running or waiting in the project. They do not run while it is disconnected. */
  waitingChanges: number;
  /** True when the disconnect needs `confirmProjectId`. */
  confirmationRequired: boolean;
  /** The sentence the page shows, and the refusal's message; null when nothing is left. */
  message: string | null;
}

const WORDS: Record<string, [string, string]> = {
  service: ['Cloud Run service', 'Cloud Run services'],
  job: ['Cloud Run job', 'Cloud Run jobs'],
  database: ['Cloud SQL database', 'Cloud SQL databases'],
  secret: ['secret', 'secrets'],
  bucket: ['bucket', 'buckets'],
  topic: ['Pub/Sub topic', 'Pub/Sub topics'],
  alert: ['alert (Cloud Monitoring)', 'alerts (Cloud Monitoring)'],
  schedule: ['Cloud Scheduler job', 'Cloud Scheduler jobs'],
};

/** "2 Cloud Run services", "1 bucket". */
export function resourceCountLabel(resourceType: string, count: number): string {
  const [one, many] = WORDS[resourceType] ?? [resourceType, `${resourceType}s`];
  return `${count} ${count === 1 ? one : many}`;
}

function joinWords(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

/** The plain sentence for what stays behind, or null when nothing does. */
export function disconnectMessage(projectId: string, managed: readonly ManagedResourceCount[], waitingChanges: number): string | null {
  if (!managed.length && waitingChanges === 0) return null;
  const sentences: string[] = [];
  if (managed.length) {
    sentences.push(`Soldeck manages ${joinWords(managed.map(entry => resourceCountLabel(entry.resourceType, entry.count)))} in ${projectId}. ` +
      'Disconnecting deletes nothing in Google Cloud: they keep running there and Google keeps billing for them, ' +
      'but Soldeck no longer syncs, deploys or changes them.');
  }
  if (waitingChanges > 0) {
    sentences.push(`${waitingChanges} ${waitingChanges === 1 ? 'change is' : 'changes are'} still running or waiting in ${projectId}. ` +
      'Soldeck does not carry on with them while the project is disconnected.');
  }
  sentences.push(`Type the project ID ${projectId} to disconnect it anyway.`);
  return sentences.join(' ');
}

/** The disconnect would leave managed resources or waiting changes behind, and the request did not name the project. */
export class DisconnectConfirmationRequired extends Error {
  readonly code = DISCONNECT_CONFIRMATION_CODE;
  readonly status = 409;
  constructor(readonly preview: ProjectDisconnectPreview) {
    super(preview.message ?? 'Type the project ID to disconnect it.');
    this.name = 'DisconnectConfirmationRequired';
  }
}

export function isDisconnectConfirmationRequired(error: unknown): error is DisconnectConfirmationRequired {
  return error instanceof DisconnectConfirmationRequired ||
    (error instanceof Error && error.name === 'DisconnectConfirmationRequired' &&
      (error as { code?: unknown }).code === DISCONNECT_CONFIRMATION_CODE);
}

export class InvalidDisconnectRequest extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidDisconnectRequest';
  }
}

/**
 * The body of `DELETE /api/cloud-targets/{id}`: nothing, or `{ "confirmProjectId": "<project ID>" }`.
 * `undefined` stands for no body.
 */
export function parseDisconnectRequest(value: unknown): { confirmProjectId: string | null } {
  if (value === undefined) return { confirmProjectId: null };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidDisconnectRequest('Send the project ID to confirm as a JSON object.');
  }
  if (Object.keys(value).some(key => key !== 'confirmProjectId')) {
    throw new InvalidDisconnectRequest('Send only confirmProjectId.');
  }
  const { confirmProjectId } = value as { confirmProjectId?: unknown };
  if (typeof confirmProjectId !== 'string' || !confirmProjectId) {
    throw new InvalidDisconnectRequest('Type the project ID to confirm.');
  }
  return { confirmProjectId };
}
