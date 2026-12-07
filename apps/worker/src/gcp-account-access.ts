import {
  ALL_CHECKED_PERMISSIONS, summarizeProjectAccess, TEST_IAM_PERMISSIONS_BATCH,
  type AccountAccessPort, type GcpAccountFolder, type GcpAccountHierarchy, type GcpAccountOrganization,
  type GcpAccountProject, type GcpProjectAccess,
} from '@soldeck/core';
import { GcpApiError, GcpUserTokenProvider, type GcpOpsAdapterOptions } from './gcp-ops-adapter';
import { GcpCredentialsError, isSignInRequiredError } from './gcp-user-credentials';

const CRM = 'https://cloudresourcemanager.googleapis.com';
/** Safety stop for pagination (500 per page: a quarter of a million entries). */
const MAX_PAGES = 500;

type Tokens = Pick<GcpUserTokenProvider, 'requestJson' | 'signedInAccount'>;

export interface GcpAccountAccessOptions extends GcpOpsAdapterOptions {
  tokens?: Tokens;
  /** Page size for the search calls (default 500, Google's maximum). */
  pageSize?: number;
  /** Retries of one call answered 429 / RATE_LIMIT_EXCEEDED (default 4). */
  rateLimitRetries?: number;
  /** First back-off wait, doubled each retry (default 1 s). */
  rateLimitDelayMs?: number;
  /** Permissions per testIamPermissions call (default and maximum: Google's limit of 100). */
  permissionBatchSize?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal!.reason ?? new DOMException('Request aborted', 'AbortError')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isRateLimited(error: unknown) {
  return error instanceof GcpApiError && (error.status === 429 || /RATE_LIMIT_EXCEEDED|rate limit|quota exceeded/i.test(error.message));
}

function plainFailure(error: unknown): string {
  if (error instanceof GcpCredentialsError) return error.message;
  if (error instanceof GcpApiError) {
    if (error.status >= 500 || error.status === 502) return 'Google Cloud did not answer. Try again in a minute.';
    return error.message;
  }
  return 'Soldeck could not ask Google Cloud. Try again in a minute.';
}

/**
 * Read-only discovery of what the signed-in Google account can see and do (round 17).
 * Uses Cloud Resource Manager v3 search (organisations, folders, active projects) and
 * `projects.testIamPermissions` against the catalog in packages/core/src/gcp-permissions.ts.
 * It never changes anything in Google Cloud.
 */
export class GcpAccountAccessAdapter implements AccountAccessPort {
  private readonly tokens: Tokens;
  private readonly pageSize: number;
  private readonly rateLimitRetries: number;
  private readonly rateLimitDelayMs: number;
  private readonly batchSize: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: GcpAccountAccessOptions = {}) {
    this.tokens = options.tokens ?? new GcpUserTokenProvider(options);
    this.pageSize = options.pageSize ?? 500;
    this.rateLimitRetries = options.rateLimitRetries ?? 4;
    this.rateLimitDelayMs = options.rateLimitDelayMs ?? 1_000;
    this.batchSize = Math.min(TEST_IAM_PERMISSIONS_BATCH, Math.max(1, Math.floor(options.permissionBatchSize ?? TEST_IAM_PERMISSIONS_BATCH)));
    this.sleep = options.sleep ?? abortableSleep;
  }

  async signedInAccount(signal?: AbortSignal): Promise<string | null> {
    try {
      return await this.tokens.signedInAccount(signal);
    } catch (error) {
      if (isSignInRequiredError(error)) return null;
      throw error;
    }
  }

  /** One call, retried with exponential back-off while Google says "slow down". */
  private async call<T>(url: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        // Discovery names no quota project: it covers many projects and must work in read-only ones.
        return await this.tokens.requestJson<T>(null, url, { ...init, ...(signal ? { signal } : {}) });
      } catch (error) {
        if (!isRateLimited(error) || attempt >= this.rateLimitRetries) throw error;
        await this.sleep(this.rateLimitDelayMs * 2 ** attempt, signal);
      }
    }
  }

  private async searchAll<T>(path: string, field: string, query: string | null, signal?: AbortSignal): Promise<T[]> {
    const items: T[] = [];
    let pageToken = '';
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = new URL(`${CRM}/v3/${path}`);
      url.searchParams.set('pageSize', String(this.pageSize));
      if (query) url.searchParams.set('query', query);
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const body = await this.call<Record<string, unknown>>(url.toString(), {}, signal);
      const found = body[field];
      if (Array.isArray(found)) items.push(...found as T[]);
      pageToken = typeof body.nextPageToken === 'string' ? body.nextPageToken : '';
      if (!pageToken) return items;
    }
    throw new Error(`Google kept returning more ${field} after ${MAX_PAGES} pages.`);
  }

  async listHierarchy(signal?: AbortSignal): Promise<GcpAccountHierarchy> {
    const account = await this.signedInAccount(signal);
    const notes: string[] = [];
    const part = async <T>(what: string, load: () => Promise<T[]>): Promise<T[]> => {
      try {
        return await load();
      } catch (error) {
        signal?.throwIfAborted();
        if (isSignInRequiredError(error)) throw error;
        notes.push(`Soldeck could not list your ${what}: ${plainFailure(error)}`);
        return [];
      }
    };
    const [organizations, folders, projects] = await Promise.all([
      part('organizations', async () => (await this.searchAll<{ name?: string; displayName?: string; state?: string }>(
        'organizations:search', 'organizations', null, signal))
        .filter(org => org.name && (!org.state || org.state === 'ACTIVE'))
        .map((org): GcpAccountOrganization => ({ name: org.name!, displayName: org.displayName || org.name! }))),
      part('folders', async () => (await this.searchAll<{ name?: string; displayName?: string; parent?: string }>(
        'folders:search', 'folders', 'state:ACTIVE', signal))
        .filter(folder => folder.name)
        .map((folder): GcpAccountFolder => ({ name: folder.name!, displayName: folder.displayName || folder.name!, parent: folder.parent ?? '' }))),
      part('projects', async () => (await this.searchAll<{ name?: string; projectId?: string; displayName?: string; parent?: string; state?: string }>(
        'projects:search', 'projects', 'state:ACTIVE', signal))
        .filter(project => project.projectId && (!project.state || project.state === 'ACTIVE'))
        .map((project): GcpAccountProject => ({
          projectId: project.projectId!,
          projectNumber: /^projects\/(\d+)$/.exec(project.name ?? '')?.[1] ?? null,
          displayName: project.displayName || project.projectId!,
          parent: project.parent || null,
        }))),
    ]);
    projects.sort((a, b) => a.displayName.localeCompare(b.displayName) || a.projectId.localeCompare(b.projectId));
    return { account, organizations, folders, projects, notes };
  }

  /** Every catalog permission the account holds in the project, asked in batches of at most 100. */
  async grantedPermissions(projectId: string, signal?: AbortSignal): Promise<string[]> {
    const granted: string[] = [];
    for (let start = 0; start < ALL_CHECKED_PERMISSIONS.length; start += this.batchSize) {
      const permissions = ALL_CHECKED_PERMISSIONS.slice(start, start + this.batchSize);
      const body = await this.call<{ permissions?: string[] }>(
        `${CRM}/v1/projects/${encodeURIComponent(projectId)}:testIamPermissions`,
        { method: 'POST', body: JSON.stringify({ permissions }) }, signal);
      granted.push(...(body.permissions ?? []));
    }
    return granted;
  }

  async checkProject(projectId: string, signal?: AbortSignal): Promise<GcpProjectAccess> {
    const account = await this.signedInAccount(signal).catch(() => null);
    try {
      return summarizeProjectAccess(projectId, await this.grantedPermissions(projectId, signal), account);
    } catch (error) {
      signal?.throwIfAborted();
      return { ...summarizeProjectAccess(projectId, [], account), error: plainFailure(error) };
    }
  }
}

export interface CheckProjectsOptions {
  /** Projects checked at the same time (default 4). */
  concurrency?: number;
  signal?: AbortSignal;
  /** Called as soon as each project's answer is known, for progressive results. */
  onResult?: (access: GcpProjectAccess) => void;
}

/** Checks many projects politely: a few at a time, in input order, stopping when `signal` aborts. */
export async function checkProjects(
  port: Pick<AccountAccessPort, 'checkProject'>,
  projectIds: readonly string[],
  options: CheckProjectsOptions = {},
): Promise<GcpProjectAccess[]> {
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 4));
  const results: GcpProjectAccess[] = new Array(projectIds.length);
  let next = 0;
  const worker = async () => {
    while (next < projectIds.length) {
      options.signal?.throwIfAborted();
      const index = next++;
      const access = await port.checkProject(projectIds[index]!, options.signal);
      results[index] = access;
      options.onResult?.(access);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, projectIds.length) }, worker));
  options.signal?.throwIfAborted();
  return results;
}
