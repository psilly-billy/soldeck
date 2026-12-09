/**
 * The old `soldeck-operator` service account (round 17). Projects connected before this version
 * have it; Soldeck no longer uses it and never removes it on its own.
 *
 * - `GET /api/cloud-targets/{id}/legacy-operator` describes what it still holds (read-only).
 * - `POST /api/cloud-targets/{id}/legacy-operator/remove` `{ "confirm": true }` removes it, as the
 *   signed-in Google account, only from an explicit click: its project roles, its roles on
 *   every state bucket recorded for the project, then the account itself. The result is recorded
 *   in the audit log.
 *
 * Both look at the project's own state bucket and at every other state bucket Soldeck recorded for
 * the project: the shared bucket of an install that set `SOLDECK_STATE_BUCKET`, and a bucket the
 * project's records were moved away from. The old account was granted a role on each of them.
 */
import type { Pool } from 'pg';
import type { ActorContext } from '../../../packages/core/src/actor';
import { legacyStateBucketFromEnv } from '../../../packages/core/src/state-location';
import { findAccessProject, type AccessProject } from '../../../packages/db/src/account-access';
import {
  describeLegacyOperator, removeLegacyOperator, type LegacyOperatorDescription, type LegacyOperatorRemoval,
} from '../../worker/src/gcp-legacy-operator';
import { GcpApiError } from '../../worker/src/gcp-ops-adapter';
import { GcpCredentialsError } from '../../worker/src/gcp-user-credentials';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';

export interface LegacyOperatorDependencies {
  pool: Pool;
  describe: (projectId: string, recordedBuckets: readonly string[]) => Promise<LegacyOperatorDescription>;
  remove: (projectId: string, recordedBuckets: readonly string[]) => Promise<LegacyOperatorRemoval>;
  /** The shared state bucket this install is configured with (`SOLDECK_STATE_BUCKET`), if any. */
  sharedStateBucket?: () => string | null;
}

async function defaultDependencies(): Promise<LegacyOperatorDependencies> {
  const { getRuntime } = await import('./runtime');
  const { pool } = await getRuntime();
  return {
    pool,
    describe: (projectId, buckets) => describeLegacyOperator(projectId, undefined, buckets),
    remove: (projectId, buckets) => removeLegacyOperator(projectId, undefined, buckets),
  };
}

/**
 * State buckets Soldeck recorded for the project, besides the project's own: where each of its
 * cloud targets keeps (or kept) its records, and the shared bucket this install is configured with.
 */
export async function recordedStateBuckets(
  pool: Pool, organizationId: string, projectId: string, sharedStateBucket: string | null,
): Promise<string[]> {
  const { rows } = await pool.query<{ bucket: string | null; previous: string | null }>(
    `SELECT state_bucket AS bucket, state_bucket_previous AS previous FROM cloud_targets
     WHERE organization_id = $1 AND project_id = $2 ORDER BY id`, [organizationId, projectId]);
  const names = [...rows.flatMap(row => [row.bucket, row.previous]), sharedStateBucket]
    .filter((name): name is string => Boolean(name));
  return [...new Set(names)];
}

class NotFound extends Error {}
class BadRequest extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

async function connectedProject(pool: Pool, actor: ActorContext, id: string): Promise<AccessProject & { cloudTargetId: string }> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new NotFound();
  // A project the account cannot reach is not found (docs/adr/0006).
  const project = await findAccessProject(pool, actor, id);
  if (!project?.cloudTargetId) throw new NotFound();
  return project as AccessProject & { cloudTargetId: string };
}

function googleFailure(error: unknown): Response | null {
  if (error instanceof GcpCredentialsError) {
    return jsonNoStore({ error: error.message, ...(error.status === 401 ? { code: 'sign_in_required' } : {}) },
      { status: error.status === 401 ? 401 : 503 });
  }
  if (error instanceof GcpApiError) {
    const denied = error.status === 403;
    return jsonNoStore({
      error: denied ? `Google refused: ${error.message}` : `Google Cloud answered: ${error.message}`,
      ...(denied ? { code: 'gcp_permission_denied' } : {}),
    }, { status: denied ? 403 : 502 });
  }
  return null;
}

function legacyOperatorErrors(error: unknown): Response | null {
  if (error instanceof NotFound) return jsonNoStore({ error: 'Project not found.' }, { status: 404 });
  if (error instanceof BadRequest) return jsonNoStore({ error: error.message }, { status: error.status });
  return googleFailure(error);
}

function answer(run: () => Promise<Response>, failure: string) {
  return respond(run, { failure, errors: legacyOperatorErrors });
}

type Context = { params: Promise<{ id: string }> };

export function legacyOperatorRoutes(load: () => Promise<LegacyOperatorDependencies> = defaultDependencies) {
  return {
    /** Read-only: what the old account still holds in the project. */
    GET(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        const deps = await load();
        const project = await connectedProject(deps.pool, actor, (await params).id);
        const buckets = await recordedStateBuckets(deps.pool, actor.organizationId, project.projectId,
          (deps.sharedStateBucket ?? legacyStateBucketFromEnv)());
        return jsonNoStore({ project, legacyOperator: await deps.describe(project.projectId, buckets) });
      }, 'Soldeck could not check for the old service account. Try again.');
    },

    /** Removes the old account, only with `{ "confirm": true }`. */
    REMOVE(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          throw new BadRequest('Send {"confirm": true} as JSON.', 415);
        }
        let body: unknown;
        try {
          body = JSON.parse(await request.text());
        } catch {
          throw new BadRequest('Invalid JSON body.');
        }
        if (!body || typeof body !== 'object' || Array.isArray(body) ||
            Object.keys(body).some(key => key !== 'confirm') || (body as { confirm?: unknown }).confirm !== true) {
          throw new BadRequest('Removing the old service account needs {"confirm": true}.');
        }
        const deps = await load();
        const project = await connectedProject(deps.pool, actor, (await params).id);
        const buckets = await recordedStateBuckets(deps.pool, actor.organizationId, project.projectId,
          (deps.sharedStateBucket ?? legacyStateBucketFromEnv)());
        let removal: LegacyOperatorRemoval;
        try {
          removal = await deps.remove(project.projectId, buckets);
        } catch (error) {
          await deps.pool.query(`INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
            VALUES ($1, $2, $3, 'legacy_operator_removed', 'failed', $4)`,
          [actor.organizationId, project.cloudTargetId, actor.actor, {
            projectId: project.projectId, error: error instanceof Error ? error.message.slice(0, 500) : 'unknown',
          }]);
          throw error;
        }
        await deps.pool.query(`INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
          VALUES ($1, $2, $3, 'legacy_operator_removed', 'succeeded', $4)`,
        [actor.organizationId, project.cloudTargetId, actor.actor, removal]);
        return jsonNoStore({ project, removal });
      }, 'Soldeck could not finish removing the old service account. Check it in Google Cloud, then try again.');
    },
  };
}
