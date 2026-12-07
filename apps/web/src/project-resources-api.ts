/**
 * Project-wide reads for views that show every Environment of a project at once (Map > List, the
 * Cost list), so they cost one request each instead of one per Environment, kind or database:
 * - `managedResources`: every Environment's Managed Resources, exactly as each Environment's list
 *   endpoints return them (service, job, database, secret, bucket order per Environment). Each
 *   Environment is read on its own: one that cannot be read is reported in `failedEnvironments`
 *   and the others are still returned;
 * - `databaseStates`: the live Cloud SQL state of the requested databases, as each database's
 *   `details` endpoint returns it. A database that cannot be read is left out, as before.
 */
import type { ActorContext } from '../../../packages/core/src/actor';
import { EnvironmentNotFound, isUuid } from '../../../packages/core/src/applications';
import type { ManagedResource } from '../../../packages/core/src/managed-resources';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { getDatabaseAdministration } from './database-admin-api';
import { getManagedResources } from './managed-resources-api';
import { getApplicationsRuntime } from './runtime';

/** At most this many databases per request (the workspace sends them in requests of this size). */
export const MAX_DATABASE_STATES = 100;

const KIND_ORDER: readonly ManagedResource['resourceType'][] = ['service', 'job', 'database', 'secret', 'bucket'];

export interface ProjectResourcesDeps {
  listEnvironments: (actor: ActorContext, cloudTargetId: string) => Promise<Array<{ id: string }>>;
  listManaged: (actor: ActorContext, environmentId: string) => Promise<ManagedResource[]>;
  databaseDetails: (actor: ActorContext, databaseId: string) => Promise<{ state?: unknown; activationPolicy?: unknown; diskSizeGb?: unknown }>;
}

const defaultDeps: ProjectResourcesDeps = {
  listEnvironments: async (actor, cloudTargetId) => (await getApplicationsRuntime(actor)).listProjectEnvironments(cloudTargetId),
  listManaged: async (actor, environmentId) => (await getManagedResources(actor)).listForEnvironment(environmentId),
  databaseDetails: async (actor, databaseId) => (await getDatabaseAdministration(actor)).details(databaseId),
};

class InvalidRequest extends Error {}

async function respond(run: () => Promise<unknown>) {
  try {
    return jsonNoStore(await run());
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof InvalidRequest) return jsonNoStore({ error: error.message }, { status: 400 });
    if (error instanceof EnvironmentNotFound) return jsonNoStore({ error: 'Project not found.' }, { status: 404 });
    return jsonNoStore({ error: 'Project resources request failed. Try again.' }, { status: 500 });
  }
}

/** An Environment whose Managed Resources could not be read; the rest of the response is complete. */
export interface FailedEnvironment {
  environmentId: string;
  error: string;
}

export interface ProjectManagedResources {
  resources: ManagedResource[];
  failedEnvironments: FailedEnvironment[];
}

function environmentError(error: unknown) {
  if (error instanceof EnvironmentNotFound) return 'This environment no longer exists.';
  return "Soldeck couldn't read this environment's resources. Try again.";
}

/**
 * `GET /api/cloud-targets/{id}/managed-resources[?environments=a,b]`: Managed Resources of every
 * Environment in the project, or of the listed ones (to retry the ones that failed).
 */
export function listProjectManagedResources(cloudTargetId: string, request: Request, deps: ProjectResourcesDeps = defaultDeps) {
  return respond(async (): Promise<ProjectManagedResources> => {
    const actor = await authorizeRequest(request);
    const raw = new URL(request.url).searchParams.get('environments');
    const only = raw === null ? null : new Set(raw.split(',').map(id => id.trim()).filter(Boolean));
    if (only && (only.size === 0 || only.size > 100 || [...only].some(id => !isUuid(id) && !/^[A-Za-z0-9_-]{1,128}$/.test(id)))) {
      throw new InvalidRequest('Send up to 100 environment ids.');
    }
    const environments = (await deps.listEnvironments(actor, cloudTargetId))
      .filter(environment => !only || only.has(environment.id));
    const lists = await Promise.allSettled(environments.map(environment => deps.listManaged(actor, environment.id)));
    const resources: ManagedResource[] = [];
    const failedEnvironments: FailedEnvironment[] = [];
    lists.forEach((list, index) => {
      if (list.status === 'fulfilled') {
        resources.push(...KIND_ORDER.flatMap(kind => list.value.filter(resource => resource.resourceType === kind)));
      } else {
        const authResponse = authErrorResponse(list.reason);
        // Being signed out or not allowed is not one Environment's problem: fail the whole request.
        if (authResponse) throw list.reason;
        failedEnvironments.push({ environmentId: environments[index].id, error: environmentError(list.reason) });
      }
    });
    return { resources, failedEnvironments };
  });
}

/**
 * `GET /api/cloud-targets/{id}/database-states?ids=a,b`: live Cloud SQL state per database id
 * (managed or existing). Scoped to the actor's organization like the per-database read it replaces.
 */
export function listProjectDatabaseStates(_cloudTargetId: string, request: Request, deps: ProjectResourcesDeps = defaultDeps) {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    const raw = new URL(request.url).searchParams.get('ids') ?? '';
    const ids = [...new Set(raw.split(',').map(id => id.trim()).filter(Boolean))];
    if (ids.length > MAX_DATABASE_STATES || ids.some(id => !isUuid(id) && !/^[A-Za-z0-9_-]{1,128}$/.test(id))) {
      throw new InvalidRequest(`Send up to ${MAX_DATABASE_STATES} database ids.`);
    }
    const states: Record<string, { state: string; activationPolicy?: string; diskSizeGb?: number }> = {};
    await Promise.all(ids.map(async id => {
      try {
        const { state, activationPolicy, diskSizeGb } = await deps.databaseDetails(actor, id);
        if (typeof state !== 'string' || !state) return;
        states[id] = {
          state,
          ...(typeof activationPolicy === 'string' ? { activationPolicy } : {}),
          ...(typeof diskSizeGb === 'number' ? { diskSizeGb } : {}),
        };
      } catch {
        // Left out: the row falls back to its structural status, as with the per-database read.
      }
    }));
    return { states };
  });
}
