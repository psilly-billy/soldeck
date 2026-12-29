import { setTimeout } from 'node:timers/promises';
import { databaseEngine, iamServiceAccountUserName, type OpenTofuEnvironment, type PlannedResource } from '@soldeck/core';
import { workloadRuntimeServiceAccountEmail } from './runtime-iam-reconciler';
import { artifactDigest, artifactJson, readArtifact, requestWithRefresh, writtenGeneration, type StructuralArtifactStore } from './structural-artifact-store';
import type { TransientReadOptions } from './transient-read';
import { explainGoogleRefusal } from './gcp-denied';
import { readGoogleError, readGoogleJson } from './google-json';

export interface DesiredRuntimeSqlUser {
  projectId: string;
  instanceName: string;
  workloadType: 'service' | 'job';
  workloadId: string;
  /** The user name Cloud SQL lists the service account under. */
  name: string;
  type: 'CLOUD_IAM_SERVICE_ACCOUNT';
  /**
   * MySQL only: the full service account email, which Cloud SQL takes when the user is created and
   * then lists under the part before `@` (`name`). PostgreSQL takes and lists the same name.
   */
  email?: string;
}

export function computeDesiredRuntimeSqlUsers(target: OpenTofuEnvironment, resources: readonly PlannedResource[]): DesiredRuntimeSqlUser[] {
  return resources.flatMap(database => {
    if (database.resourceType !== 'database' || !database.spec.iamAuthEnabled) return [];
    return resources.flatMap(workload => {
      if ((workload.resourceType !== 'service' && workload.resourceType !== 'job') ||
          !database.spec.boundWorkloads.includes(workload.spec.name)) return [];
      const email = workloadRuntimeServiceAccountEmail(target.organizationId, target.environmentId,
        workload.resourceType, workload.id, target.projectId);
      const engine = databaseEngine(database.spec);
      return [{
        projectId: target.projectId, instanceName: database.spec.name,
        workloadType: workload.resourceType, workloadId: workload.id,
        name: iamServiceAccountUserName(email, engine),
        type: 'CLOUD_IAM_SERVICE_ACCOUNT' as const,
        ...(engine === 'mysql' ? { email } : {}),
      }];
    });
  });
}

interface SqlOperation { name: string; status: string; error?: { errors?: unknown[] }; operationType?: string }
interface SqlUser { name: string; type: string }
export interface RuntimeSqlUserPort {
  list(user: DesiredRuntimeSqlUser): Promise<SqlUser[]>;
  create(user: DesiredRuntimeSqlUser): Promise<SqlOperation>;
  pending(user: DesiredRuntimeSqlUser): Promise<SqlOperation[]>;
  operation(user: DesiredRuntimeSqlUser, name: string): Promise<SqlOperation>;
}

export function cloudSqlRuntimeUserPort(
  resolveToken: (refresh: boolean) => Promise<string>, fetchImpl = fetch, readRetry?: TransientReadOptions,
): RuntimeSqlUserPort {
  async function request<T>(user: DesiredRuntimeSqlUser, path: string, body?: object): Promise<T> {
    // Reads (users, operations) are tried again after 429 or 5xx (transient-read.ts); creating a user is sent once.
    const response = await requestWithRefresh(resolveToken, fetchImpl,
      `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(user.projectId)}/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }, readRetry);
    if (!response.ok) {
      const explained = explainGoogleRefusal(response.status, await readGoogleError(response));
      throw new Error(`Cloud SQL runtime user request failed for ${user.instanceName} (HTTP ${response.status}).${explained ? ` ${explained.message}` : ''}`);
    }
    return readGoogleJson<T>(response);
  }
  async function list<T>(user: DesiredRuntimeSqlUser, path: string) {
    const items: T[] = [];
    let pageToken: string | undefined;
    do {
      const separator = path.includes('?') ? '&' : '?';
      const page: { items?: T[]; nextPageToken?: string } = await request(user,
        pageToken ? path + separator + 'pageToken=' + encodeURIComponent(pageToken) : path);
      items.push(...(page.items ?? []));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return items;
  }
  return {
    list: user => list(user, `instances/${encodeURIComponent(user.instanceName)}/users`),
    create: user => request(user, `instances/${encodeURIComponent(user.instanceName)}/users`, { name: user.email ?? user.name, type: user.type }),
    pending: async user => (await list<SqlOperation>(user, `operations?instance=${encodeURIComponent(user.instanceName)}`))
      .filter(operation => operation.operationType === 'CREATE_USER' && operation.status !== 'DONE'),
    operation: (user, name) => request(user, 'operations/' + encodeURIComponent(name)),
  };
}

function uncertainCreation(user: DesiredRuntimeSqlUser) {
  return new Error(`Cloud SQL user creation outcome is uncertain for ${user.name} on ${user.instanceName}.`);
}

async function waitForOperation(
  port: RuntimeSqlUserPort, user: DesiredRuntimeSqlUser, name: string, operation: SqlOperation,
) {
  for (let attempt = 0; attempt <= 60; attempt++) {
    if (!operation || operation.name !== name) throw uncertainCreation(user);
    if (operation.status === 'DONE') return operation;
    if (operation.status !== 'PENDING' && operation.status !== 'RUNNING') throw uncertainCreation(user);
    if (attempt === 60) break;
    await setTimeout(1000);
    operation = await port.operation(user, name);
  }
  throw new Error(`Cloud SQL user creation is still pending for ${user.name}.`);
}

function operationFailed(operation: SqlOperation, user: DesiredRuntimeSqlUser) {
  if (operation.error === undefined) return false;
  if (!Array.isArray(operation.error?.errors)) throw uncertainCreation(user);
  return operation.error.errors.length > 0;
}

export async function reconcileRuntimeSqlUsers(
  store: StructuralArtifactStore, prefix: string, desired: readonly DesiredRuntimeSqlUser[], port: RuntimeSqlUserPort,
) {
  for (const user of desired) {
    const identity = artifactDigest(artifactJson([user.projectId, user.instanceName, user.name, user.type]));
    const key = `${prefix}/sql-users/${identity}.json`;
    const object = await readArtifact(store, key);
    const previous = object ? JSON.parse(object.bytes.toString()) as { identity: string; operation?: string } : undefined;
    if (object && (previous?.identity !== identity ||
        (previous.operation !== undefined && (typeof previous.operation !== 'string' || !previous.operation)))) {
      throw new Error('Invalid Cloud SQL runtime user checkpoint.');
    }
    let generation = object?.generation ?? '0';
    const persist = async (operation?: string) => {
      generation = writtenGeneration(await store.put(key, artifactJson({ identity, operation }), generation));
    };
    const exists = async () => {
      const matching = (await port.list(user)).filter(candidate => candidate.name === user.name);
      if (matching.some(candidate => candidate.type !== user.type)) {
        throw new Error(`Cloud SQL user ${user.name} on ${user.instanceName} has a conflicting user type.`);
      }
      return matching.length > 0;
    };
    if (await exists()) continue;
    if (previous?.operation) {
      const operation = await waitForOperation(port, user, previous.operation, await port.operation(user, previous.operation));
      const failed = operationFailed(operation, user);
      if (await exists()) continue;
      if (!failed) throw new Error(`Cloud SQL did not return the created user ${user.name}.`);
      if ((await port.pending(user)).length !== 0) throw uncertainCreation(user);
    } else if (previous) {
      const pending = await port.pending(user);
      // Instance-scoped operations don't identify the username. Wait only on a single candidate.
      if (pending.length > 1 || pending.length === 1 && !pending[0].name) throw uncertainCreation(user);
      if (pending.length === 1) {
        const operation = await waitForOperation(port, user, pending[0].name, pending[0]);
        const failed = operationFailed(operation, user);
        if (await exists()) continue;
        if (!failed) throw new Error(`Cloud SQL did not return the created user ${user.name}.`);
      }
      if (await exists()) continue;
      if ((await port.pending(user)).length !== 0) throw uncertainCreation(user);
    }

    await persist();
    const created = await port.create(user);
    if (typeof created?.name !== 'string' || !created.name) {
      throw new Error('Cloud SQL did not return a user creation operation handle.');
    }
    await persist(created.name);
    const operation = await waitForOperation(port, user, created.name, created);
    if (operationFailed(operation, user)) {
      if (await exists()) continue;
      throw new Error(`Cloud SQL user creation failed for ${user.name} on ${user.instanceName}.`);
    }
    if (!await exists()) throw new Error(`Cloud SQL did not return the created user ${user.name}.`);
  }
}
