import type { ActorContext } from '../../../packages/core/src/actor';
import { DatabaseAdminError, unavailableReadMessage, type AdminMutationResult, type DatabaseAdminExecutionDependencies } from '../../../packages/core/src/database-admin';
import type { Pool } from 'pg';
import { databaseAdministration } from '../../../packages/db/src/database-admin';
import { findStateRowFor } from '../../../packages/db/src/state-location';
import { migrateDatabaseAdminMutations } from '../../../packages/db/src/migrations/012-database-admin-mutations';
import { migrateDatabaseAdminMetadata } from '../../../packages/db/src/migrations/015-database-admin-metadata';
import { migrateDatabaseHardening } from '../../../packages/db/src/migrations/016-database-hardening';
import { GcpDatabaseAdminAdapter } from '@soldeck/gcp/gcp-database-admin';
import { FakeDatabaseAdminAdapter } from '@soldeck/gcp/fakes/gcp-database-admin';
import { GcsStructuralArtifactStore } from '@soldeck/gcp/structural-artifact-store';
import { verifySavedPlanBundle } from '@soldeck/gcp/structural-plan-bundle';
import { getUserAccessToken, invalidateUserCredentials } from '@soldeck/gcp/gcp-user-credentials';
import { respond } from './api-route';
import { authorizeRequest } from './auth';
import { requestJson } from './json-body';
import { splitConfirmOverrides } from '../../../packages/core/src/overrides';
import { getRuntime } from './runtime';

const useFake = process.env.SOLDECK_USE_FAKE_CLOUD === 'true';
const port = useFake
  ? new FakeDatabaseAdminAdapter()
  : new GcpDatabaseAdminAdapter();

let cachedPlanVerifier: DatabaseAdminExecutionDependencies | undefined;
const artifactStores = new Map<string, GcsStructuralArtifactStore>();

/**
 * Saved plans are verified in the project's own recorded state bucket, read from the database (the
 * web process never needs SOLDECK_STATE_BUCKET and never creates a bucket).
 */
function getDatabaseAdminDependencies(pool: Pool): DatabaseAdminExecutionDependencies {
  if (cachedPlanVerifier) return cachedPlanVerifier;
  if (useFake) {
    // Do NOT fabricate an always-successful verifier when no real durable bundle store is configured.
    cachedPlanVerifier = {};
    return cachedPlanVerifier;
  }
  cachedPlanVerifier = {
    async verifyPlanBundle(environment, planRef) {
      const bucket = (await findStateRowFor(pool, environment))?.bucket;
      if (!bucket) throw new Error('Soldeck\'s records bucket for this project does not exist yet, so the prepared change cannot be checked.');
      let store = artifactStores.get(bucket);
      if (!store) {
        store = new GcsStructuralArtifactStore(bucket, refresh => {
          if (refresh) invalidateUserCredentials();
          return getUserAccessToken();
        });
        artifactStores.set(bucket, store);
      }
      return verifySavedPlanBundle(store, bucket, environment, planRef);
    },
  };
  return cachedPlanVerifier;
}

let migratedAdminPool: WeakSet<object> | undefined;

export async function getDatabaseAdministration(actor: ActorContext) {
  const runtime = await getRuntime();
  migratedAdminPool ??= new WeakSet();
  if (!migratedAdminPool.has(runtime.pool)) {
    await migrateDatabaseAdminMutations(runtime.pool);
    await migrateDatabaseAdminMetadata(runtime.pool);
    await migrateDatabaseHardening(runtime.pool);
    migratedAdminPool.add(runtime.pool);
  }
  return databaseAdministration(runtime.pool, actor, port, runtime.boss, getDatabaseAdminDependencies(runtime.pool));
}

export type DatabaseAdministrationService = ReturnType<typeof databaseAdministration>;
type GetService = (actor: ActorContext) => Promise<DatabaseAdministrationService>;
type Section = 'details' | 'logical-databases' | 'users' | 'replicas';

const NO_STORE = { 'Cache-Control': 'no-store' };

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

const answer = (run: () => Promise<Response>) => respond(run, {
  failure: 'Database administration request failed.',
  errors: error => {
    if (error instanceof DatabaseAdminError) return jsonResponse({ error: error.message }, error.status);
    // A Google read still busy after the shared retries: name what could not be read.
    const busy = unavailableReadMessage(error);
    return busy ? jsonResponse({ error: busy }, 503) : null;
  },
});

function respondMutationResult(result: AdminMutationResult, completedStatus: 200 | 201): Response {
  if (result.mutation.status === 'running') {
    return jsonResponse(result, 202);
  }
  if (result.mutation.status === 'recovery_required') {
    return jsonResponse(
      {
        ...result,
        error: 'This database change needs recovery. Open it to see what happened and how to finish it.',
      },
      409,
    );
  }
  return jsonResponse(result, completedStatus);
}

export function databaseAdminHandler(
  id: string,
  section: Section,
  request: Request,
  get: GetService = getDatabaseAdministration,
) {
  return answer(async () => {
    if (request.method === 'GET') {
      const actor = await authorizeRequest(request);
      const service = await get(actor);
      if (section === 'replicas') return jsonResponse({ replicas: await service.listReplicas(id) });
      if (section === 'details') return jsonResponse(await service.details(id));
      if (section === 'logical-databases') return jsonResponse({ databases: await service.listDatabases(id) });
      return jsonResponse({ users: await service.listUsers(id) });
    }
    const actor = await authorizeRequest(request);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return jsonResponse({ error: 'Send an application/json request body.' }, 415);
    }
    const raw = await requestJson(request);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DatabaseAdminError('Provide a JSON object body.');
    }
    const { body: fields, confirmed } = splitConfirmOverrides(raw as Record<string, unknown>);
    const service = await get(actor);
    if (section === 'logical-databases') {
      if (request.method === 'POST') return respondMutationResult(await service.createDatabase(id, fields, confirmed), 201);
      if (request.method === 'DELETE') return respondMutationResult(await service.deleteDatabase(id, fields, confirmed), 200);
    }
    if (section === 'users') {
      if (request.method === 'POST') return respondMutationResult(await service.createUser(id, fields, confirmed), 201);
      if (request.method === 'PATCH') return respondMutationResult(await service.rotatePassword(id, fields, confirmed), 200);
      if (request.method === 'DELETE') return respondMutationResult(await service.deleteUser(id, fields, confirmed), 200);
    }
    return jsonResponse({ error: 'Method not allowed.' }, 405);
  });
}

export function listDatabaseMutationsHandler(
  databaseId: string,
  request: Request,
  get: GetService = getDatabaseAdministration,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const service = await get(actor);
    const mutations = await service.listMutations(databaseId);
    return jsonResponse({ mutations }, 200);
  });
}

export function getDatabaseMutationHandler(
  databaseId: string,
  mutationId: string,
  request: Request,
  get: GetService = getDatabaseAdministration,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const service = await get(actor);
    const mutation = await service.getMutation(databaseId, mutationId);
    return jsonResponse(mutation, 200);
  });
}

export function reconcileDatabaseMutationHandler(
  databaseId: string,
  mutationId: string,
  request: Request,
  get: GetService = getDatabaseAdministration,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    let fields: Record<string, unknown> = {};
    const raw = (await request.text()).trim();
    if (raw.length > 0) {
      if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return jsonResponse({ error: 'Send an application/json request body.' }, 415);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return jsonResponse({ error: 'Invalid JSON body.' }, 400);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new DatabaseAdminError('Provide a JSON object body.');
      }
      fields = parsed as Record<string, unknown>;
    }
    const service = await get(actor);
    const mutation = await service.reconcileMutation(databaseId, mutationId, fields);
    return jsonResponse(mutation, mutation.status === 'running' ? 202 : 200);
  });
}
