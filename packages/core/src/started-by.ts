import type { ActorContext } from './actor';

/**
 * Who started an Operation or Deployment. Always derived on the server from the authenticated
 * session or from the Soldeck process doing the work, never from a request body.
 */
export type StartedByKind = 'operator' | 'scheduled_sync' | 'github_push' | 'system';

export const STARTED_BY_KINDS: readonly StartedByKind[] = ['operator', 'scheduled_sync', 'github_push', 'system'];

export interface StartedBy {
  kind: StartedByKind;
  /** The operator's Soldeck identity (`operator`), or the Soldeck process (`system`, `scheduled_sync`). */
  name?: string;
  /** GitHub login of the push sender (`github_push`). */
  login?: string;
  /** `owner/repo` of the pushed or polled repository. */
  repository?: string;
  branch?: string;
}

export function startedByOperator(actor: Pick<ActorContext, 'actor'>): StartedBy {
  return { kind: 'operator', name: actor.actor };
}

/** The `started_by_details` column: everything except the kind, which has its own column. */
export function startedByDetails(startedBy: StartedBy): Omit<StartedBy, 'kind'> {
  const { kind: _kind, ...details } = startedBy;
  return details;
}

/** The Soldeck process that polls a GitHub branch for new commits and deploys them. */
export const GITHUB_BRANCH_POLLER = 'github-branch-poller';
// Only the scheduler starts scheduled syncs. The discovery worker runs every sync, whoever asked
// for it, so its entries alone do not say a schedule started them.
const SCHEDULED_SYNC_ACTORS = new Set(['discovery scheduler', GITHUB_BRANCH_POLLER]);
const SYSTEM_ACTORS = new Set(['system', 'guardrail policy engine']);
const SYSTEM_ACTOR_PATTERN = / (worker|reconciler)$/;

/**
 * Reads who started something from an Audit Log actor string, for records written before the
 * initiator was stored. Soldeck's own processes and GitHub pushes have fixed actor names; anything
 * else is the name an operator signed in with.
 */
export function startedByFromActor(actor: string | null | undefined): StartedBy | null {
  const raw = (actor ?? '').trim();
  if (!raw) return null;
  const key = raw.toLowerCase();
  if (key.startsWith('github:') && raw.length > 7) return { kind: 'github_push', login: raw.slice(7) };
  if (key === 'github' || key === 'github-webhook') return { kind: 'github_push' };
  if (SCHEDULED_SYNC_ACTORS.has(key)) return { kind: 'scheduled_sync', name: raw };
  if (SYSTEM_ACTORS.has(key) || SYSTEM_ACTOR_PATTERN.test(key)) return { kind: 'system', name: raw };
  return { kind: 'operator', name: raw };
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : undefined;
}

/** Validates a stored or transported value; anything malformed reads as unknown. */
export function parseStartedBy(value: unknown): StartedBy | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!STARTED_BY_KINDS.includes(record.kind as StartedByKind)) return null;
  const startedBy: StartedBy = { kind: record.kind as StartedByKind };
  for (const key of ['name', 'login', 'repository', 'branch'] as const) {
    const text = optionalText(record[key]);
    if (text) startedBy[key] = text;
  }
  return startedBy;
}

/**
 * A Deployment queued by Soldeck's periodic GitHub branch polling. Stored as `scheduled_sync`
 * (migration 046) with the poller's name and the polled repository and branch.
 */
export function isGithubBranchUpdate(startedBy: StartedBy | null | undefined): boolean {
  return startedBy?.kind === 'scheduled_sync' && startedBy.name?.toLowerCase() === GITHUB_BRANCH_POLLER;
}

/**
 * One short phrase: "Started by you", "Scheduled sync", "GitHub branch update",
 * "GitHub push by octocat", "System".
 * `viewer` is the signed-in actor; an operator who is someone else is named.
 */
export function startedByLabel(startedBy: StartedBy | null | undefined, viewer?: string | null): string {
  if (!startedBy) return 'Unknown';
  switch (startedBy.kind) {
    case 'operator':
      return !startedBy.name || (viewer && startedBy.name === viewer) ? 'Started by you' : `Started by ${startedBy.name}`;
    case 'scheduled_sync':
      return isGithubBranchUpdate(startedBy) ? 'GitHub branch update' : 'Scheduled sync';
    case 'github_push':
      return startedBy.login ? `GitHub push by ${startedBy.login}` : 'GitHub push';
    case 'system':
      return 'System';
  }
}

/** Extra context for a tooltip, e.g. the repository and branch of a push. */
export function startedByDescription(startedBy: StartedBy | null | undefined): string | null {
  if (!startedBy) return null;
  const where = [startedBy.repository, startedBy.branch].filter(Boolean).join(' @ ');
  if (startedBy.kind === 'github_push') return where ? `Push to ${where}` : null;
  if (isGithubBranchUpdate(startedBy)) return where || null;
  if (startedBy.kind === 'scheduled_sync') return where ? `New commit found on ${where}` : startedBy.name ?? null;
  if (startedBy.kind === 'system') return startedBy.name ?? null;
  return null;
}
