import type { GcpFetch } from '../../packages/gcp/src/gcp-token-provider';
import type { CloudSqlOperationHandle } from '../../packages/core/src/operations';

// The live tests are locked to one project and one instance: the ones the person running them names
// explicitly. Without these settings the placeholders below match nothing real, and the live tests skip.
export const ALLOWED_LIVE_PROJECT_ID = process.env.SOLDECK_LIVE_SMOKE_PROJECT_ID?.trim() || 'example-sandbox-project';
export const ALLOWED_LIVE_REGION = 'europe-west1';
export const ALLOWED_LIVE_INSTANCE = process.env.SOLDECK_LIVE_SMOKE_INSTANCE?.trim() || 'test-db';
export const ALLOWED_LIVE_TARGET_ID = 'ae326aa3-41f9-49a0-a6f1-23c217df81cc';

export interface LiveSmokeGuardScope {
  projectId: string;
  region: string;
  instanceName: string;
  targetId: string;
  ephemeralDbName: string;
  ephemeralUserName: string;
}

export function assertLiveSmokeScope(scope: {
  projectId?: string;
  region?: string;
  instanceName?: string;
  targetId?: string;
}): void {
  if (scope.projectId !== ALLOWED_LIVE_PROJECT_ID) {
    throw new Error(`Live database smoke is hard-locked to project "${ALLOWED_LIVE_PROJECT_ID}".`);
  }
  if (scope.region !== ALLOWED_LIVE_REGION) {
    throw new Error(`Live database smoke is hard-locked to region "${ALLOWED_LIVE_REGION}".`);
  }
  if (scope.instanceName !== ALLOWED_LIVE_INSTANCE) {
    throw new Error(`Live database smoke is hard-locked to instance "${ALLOWED_LIVE_INSTANCE}".`);
  }
  if (scope.targetId !== ALLOWED_LIVE_TARGET_ID) {
    throw new Error(`Live database smoke is hard-locked to target "${ALLOWED_LIVE_TARGET_ID}".`);
  }
}

const READ_ONLY_ALLOWED_HOSTS = new Set([
  'sqladmin.googleapis.com',
  'monitoring.googleapis.com',
  'cloudresourcemanager.googleapis.com',
  'run.googleapis.com',
  'secretmanager.googleapis.com',
  'storage.googleapis.com',
  'compute.googleapis.com',
  'servicenetworking.googleapis.com',
  'logging.googleapis.com',
  'serviceusage.googleapis.com',
]);

function parseJsonBody(body: RequestInit['body']): Record<string, unknown> | null {
  if (typeof body !== 'string') return null;
  try {
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function assertUrlReferencesAllowedProject(url: URL, projectId: string): void {
  const full = `${url.pathname}${url.search}`;
  const projectMatches = [...full.matchAll(/projects\/([^/:?&]+)/g)].map(m => decodeURIComponent(m[1]));
  for (const match of projectMatches) {
    if (match !== '-' && match !== projectId) {
      throw new Error(`Live smoke guard blocked request referencing unexpected project "${match}".`);
    }
  }
  const projectQuery = url.searchParams.get('project');
  if (projectQuery && projectQuery !== projectId) {
    throw new Error(`Live smoke guard blocked query referencing unexpected project "${projectQuery}".`);
  }
}

/**
 * Wraps fetch with a strict allowlist that prevents accidental mutation of anything
 * outside the two exact random ephemeral names generated for this run on `test-db`.
 */
export function createLiveSmokeFetchGuard(
  baseFetch: GcpFetch,
  scope: LiveSmokeGuardScope,
): GcpFetch {
  assertLiveSmokeScope(scope);
  if (!/^soldeck_smoke_[0-9a-f]{8,}$/.test(scope.ephemeralDbName)) {
    throw new Error('Ephemeral smoke database name must match soldeck_smoke_<hex>.');
  }
  if (!/^soldeck_smoke_[0-9a-f]{8,}$/.test(scope.ephemeralUserName)) {
    throw new Error('Ephemeral smoke user name must match soldeck_smoke_<hex>.');
  }

  const encodedProject = encodeURIComponent(scope.projectId);
  const encodedInstance = encodeURIComponent(scope.instanceName);
  const dbCollectionPath = `/v1/projects/${encodedProject}/instances/${encodedInstance}/databases`;
  const dbItemPath = `${dbCollectionPath}/${encodeURIComponent(scope.ephemeralDbName)}`;
  const usersPath = `/v1/projects/${encodedProject}/instances/${encodedInstance}/users`;
  const testPermsPath = `/v1/projects/${encodedProject}:testIamPermissions`;

  return (input, init) => {
    if (typeof input !== 'string' && !(input instanceof URL)) {
      throw new Error('Live smoke guard blocked non-URL fetch input (Request objects are disallowed).');
    }
    const rawUrl = typeof input === 'string' ? input : input.toString();
    const url = new URL(rawUrl);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.protocol !== 'https:') {
      throw new Error(`Live smoke guard blocked non-HTTPS URL: ${url.origin}`);
    }
    if (!READ_ONLY_ALLOWED_HOSTS.has(url.hostname)) {
      throw new Error(`Live smoke guard blocked host: ${url.hostname}`);
    }
    assertUrlReferencesAllowedProject(url, scope.projectId);

    if (method === 'GET') {
      return baseFetch(input, init);
    }

    if (method === 'POST' && url.hostname === 'cloudresourcemanager.googleapis.com' && url.pathname === testPermsPath) {
      return baseFetch(input, init);
    }

    if (method === 'POST' && url.hostname === 'logging.googleapis.com' && url.pathname === '/v2/entries:list') {
      const body = parseJsonBody(init?.body);
      const resourceNames = Array.isArray(body?.resourceNames) ? body.resourceNames : [];
      if (resourceNames.every(rn => rn === `projects/${scope.projectId}`)) {
        return baseFetch(input, init);
      }
      throw new Error('Live smoke guard blocked logging query outside allowed sandbox project.');
    }

    if (url.hostname === 'sqladmin.googleapis.com') {
      if (method === 'POST' && url.pathname === dbCollectionPath) {
        const body = parseJsonBody(init?.body);
        if (body?.name === scope.ephemeralDbName) return baseFetch(input, init);
        throw new Error(`Live smoke guard blocked database create for unexpected name "${String(body?.name)}".`);
      }
      if (method === 'DELETE' && url.pathname === dbItemPath) {
        return baseFetch(input, init);
      }
      if (method === 'POST' && url.pathname === usersPath) {
        const body = parseJsonBody(init?.body);
        if (body?.name === scope.ephemeralUserName) return baseFetch(input, init);
        throw new Error(`Live smoke guard blocked user create for unexpected name "${String(body?.name)}".`);
      }
      if ((method === 'PUT' || method === 'DELETE') && url.pathname === usersPath) {
        const queryName = url.searchParams.get('name');
        if (queryName === scope.ephemeralUserName) {
          if (method === 'PUT') {
            const body = parseJsonBody(init?.body);
            if (body?.name !== scope.ephemeralUserName) {
              throw new Error('Live smoke guard blocked user update with mismatched body name.');
            }
          }
          return baseFetch(input, init);
        }
        throw new Error(`Live smoke guard blocked user ${method} for unexpected name "${String(queryName)}".`);
      }
    }

    throw new Error(`Live smoke guard blocked disallowed request: ${method} ${url.hostname}${url.pathname}`);
  };
}

/**
 * Tracks in-flight Cloud SQL operations across sequential live smoke tests and cleanup.
 * Unsettled handles are retained (never overwritten) and block further mutations or
 * overlapping cleanup deletes until they settle to DONE.
 */
export class LiveSmokeOperationTracker {
  private readonly pending = new Map<string, CloudSqlOperationHandle>();

  pendingHandles(): CloudSqlOperationHandle[] {
    return [...this.pending.values()];
  }

  hasPending(): boolean {
    return this.pending.size > 0;
  }

  assertNoPending(context: string): void {
    if (this.pending.size > 0) {
      const names = this.pendingHandles().map(h => h.operationName).join(', ');
      throw new Error(`Refusing to ${context} while earlier Cloud SQL operation(s) remain unsettled: ${names}`);
    }
  }

  recordSubmitted(handle: CloudSqlOperationHandle): void {
    this.pending.set(handle.operationName, handle);
  }

  markSettled(handle: CloudSqlOperationHandle): void {
    this.pending.delete(handle.operationName);
  }

  async settlePending(
    poll: (handle: CloudSqlOperationHandle, deadlineEpochMs: number) => Promise<void>,
    deadlineEpochMs: number,
  ): Promise<{ settled: boolean; errors: string[] }> {
    const errors: string[] = [];
    for (const handle of this.pendingHandles()) {
      try {
        await poll(handle, deadlineEpochMs);
        this.markSettled(handle);
      } catch (err) {
        errors.push(
          `Operation ${handle.operationName} remained unsettled: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { settled: this.pending.size === 0, errors };
  }
}
