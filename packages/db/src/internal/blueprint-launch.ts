/**
 * Blueprints in the managed resources store (`managedResources`): the preview of a Blueprint and its
 * launch, which creates its resources and one change that sets them up. When the Blueprint has an
 * application image (n8n), the launch pins it to a digest when it is requested and carries it on the
 * change, so the main service deploys it once it is set up (docs/blueprints.md, docs/adr/0019).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import {
  BlueprintError, blueprintCost, blueprintCostResources, blueprintHasPublicService, blueprintLaunchImage, blueprintSetup, expandBlueprint,
  getBlueprintDefinition,
  parseBlueprintLaunchRequest, parseBlueprintPreviewRequest, type BlueprintLaunchResponse, type BlueprintPreviewResponse,
} from '../../../core/src/blueprints';
import { AuthorizationError, type ActorContext } from '../../../core/src/actor';
import { costConfirmationWarning } from '../../../core/src/cost-confirmation';
import type { ImageForDeploy, ImageResolverPort } from '../../../core/src/image-reference';
import {
  authorizePublicAccess, EnvironmentLockedError, type ManagedResource, type StructuralChange,
} from '../../../core/src/managed-resources';
import { requireOverrides, splitConfirmOverrides } from '../../../core/src/overrides';
import { checkBlueprintResources, lockBlueprintResources } from '../blueprints';
import type { ChangeQueueScope } from '../change-queue';
import { readInstallSettings } from '../install-settings';
import { carryBlueprintImage, resolveBlueprintImage } from './image-deploy';
import { assertUnlocked } from './structural-change-checks';
import { appendAudit, enqueue, findChange, findEnvironment, transaction, type TargetEnvironment } from './structural-change-records';
import { isUuid } from '../../../core/src/applications';
import { hiddenTargetsOf } from '../project-reach';
import {
  BLUEPRINT_SETUP_QUEUE, blueprintSetupStatus, blueprintSetupStatuses, type BlueprintSetupStatus,
} from './blueprint-setup-records';

/** What the Blueprint methods use of the store that holds them. */
export interface BlueprintLaunchStore {
  pool: Pool;
  boss: PgBoss;
  scope: string | ActorContext;
  organizationId: string;
  actorName: string;
  requestQueue(environmentId: string): ChangeQueueScope | undefined;
  insertChange(client: PoolClient, environment: TargetEnvironment, resource: ManagedResource, action: StructuralChange['action']): Promise<StructuralChange>;
  /** The columns of a managed resource as the store reads them. */
  resourceColumns: string;
  imageResolver?: ImageResolverPort;
}

/** `previewBlueprint` and `launchBlueprint` of the managed resources store. */
export function blueprintLaunchMethods(store: BlueprintLaunchStore) {
  const { pool, boss, scope, organizationId, actorName, requestQueue, insertChange, resourceColumns, imageResolver } = store;

  function assertActor() {
    if (typeof scope === 'string') throw new AuthorizationError('Authentication is required.', 401);
  }

  /**
   * The answer of the launch an earlier request with this requestId made (its answer was lost and the
   * page sent it again), or null when there is none. Another Blueprint request under the same requestId is refused.
   */
  async function replayedLaunch(client: Pool | PoolClient, environmentId: string, requestId: string,
    paramsHash: string): Promise<BlueprintLaunchResponse | null> {
    const { rows: [previous] } = await client.query<{ launchId: string; paramsHash: string; changeId: string }>(`
      SELECT id AS "launchId", params_hash AS "paramsHash", structural_change_id AS "changeId"
      FROM blueprint_launches WHERE organization_id = $1 AND environment_id = $2 AND request_id = $3`,
    [organizationId, environmentId, requestId]);
    if (!previous) return null;
    if (previous.paramsHash !== paramsHash) {
      throw new BlueprintError('request_conflict', 'This requestId already belongs to a different Blueprint request.', 409);
    }
    const { rows: resources } = await client.query<ManagedResource>(`
      SELECT ${resourceColumns} FROM managed_resources
      WHERE organization_id = $1 AND environment_id = $2 AND id IN (
        SELECT managed_resource_id FROM blueprint_launch_resources WHERE organization_id = $1 AND environment_id = $2 AND launch_id = $3
      ) ORDER BY (SELECT ordinal FROM blueprint_launch_resources
        WHERE organization_id = $1 AND environment_id = $2 AND launch_id = $3 AND managed_resource_id = managed_resources.id)`,
    [organizationId, environmentId, previous.launchId]);
    return { launchId: previous.launchId, change: await findChange(client, scope, previous.changeId), resources, replayed: true };
  }

  return {
    /** Where the database setup of each Blueprint launch in the environment stands (`GET …/blueprints/setup`). Reads only. */
    async blueprintSetups(environmentId: string): Promise<{ setups: BlueprintSetupStatus[] }> {
      const environment = await findEnvironment(pool, scope, environmentId);
      return { setups: await blueprintSetupStatuses(pool, organizationId, environment.id, typeof scope === 'string' ? [] : hiddenTargetsOf(scope)) };
    },

    /**
     * "Try setup again" (`POST …/blueprints/setup`, `{ launchId }`): after a failed try (at once, not
     * after the wait), after Soldeck stopped trying, or after the follow-up change failed or was
     * discarded (it is requested again, with the launch's image). The sweep runs it within seconds.
     */
    async retryBlueprintSetup(environmentId: string, input: unknown): Promise<BlueprintSetupStatus> {
      assertActor();
      // The environment first: one the account cannot reach ends as one that does not exist, whatever the input.
      const environment = await findEnvironment(pool, scope, environmentId);
      const launchId = input && typeof input === 'object' && !Array.isArray(input) ? (input as { launchId?: unknown }).launchId : undefined;
      if (!input || typeof input !== 'object' || Object.keys(input).some(key => key !== 'launchId') || !isUuid(launchId)) {
        throw new BlueprintError('invalid_blueprint_request', 'Send the launchId of the Blueprint launch whose setup to try again.');
      }
      if (environment.disconnected) throw new BlueprintError('target_disconnected', 'Connect the project before trying the setup again.', 409);
      return transaction(pool, async client => {
        // One "Try setup again" at a time per launch.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`blueprint-setup-retry/${launchId}`]);
        const status = await blueprintSetupStatus(client, organizationId, environment.id, launchId);
        if (!status) throw new BlueprintError('launch_not_found', 'This environment has no Blueprint launch with a database setup under that id.', 404);
        if (!status.canRetry) {
          throw new BlueprintError('setup_not_retryable', status.state === 'done'
            ? `${status.service} is connected to its database already: there is nothing to try again.`
            : `There is nothing to try again yet: ${status.message}`, 409);
        }
        await client.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details)
          SELECT e.organization_id, e.application_id, e.id, e.cloud_target_id, $3, 'blueprint_setup_retry', 'queued', $4
          FROM environments e WHERE e.organization_id = $1 AND e.id = $2`,
        [organizationId, environment.id, actorName, { launchId, blueprintId: status.blueprintId, service: status.service, previousState: status.state }]);
        await boss.send(BLUEPRINT_SETUP_QUEUE, {}, { db: { executeSql: (sql, values) => client.query(sql, values) } });
        return (await blueprintSetupStatus(client, organizationId, environment.id, launchId))!;
      });
    },

    async previewBlueprint(environmentId: string, input: unknown): Promise<BlueprintPreviewResponse> {
      const { blueprintId, params, requestId = randomUUID() } = parseBlueprintPreviewRequest(input);
      const blueprint = getBlueprintDefinition(blueprintId)!;
      // Named for the launch that will carry this requestId, so the preview shows the exact names.
      const resources = expandBlueprint(blueprintId, params, requestId);
      const environment = await findEnvironment(pool, scope, environmentId);
      const blockers: BlueprintPreviewResponse['blockers'] = [];
      try {
        assertActor();
      } catch (error) {
        if (!(error instanceof AuthorizationError)) throw error;
        blockers.push({ error: error.message, code: 'launch_forbidden' });
      }
      if (environment.disconnected) {
        blockers.push({ error: 'Connect the project before launching a Blueprint.', code: 'target_disconnected' });
      }
      try {
        // A preview only: the copied-database warning is asked when the Blueprint is launched.
        await assertUnlocked(pool, organizationId, environmentId, undefined, false, null);
      } catch (error) {
        if (!(error instanceof EnvironmentLockedError)) throw error;
        blockers.push({ error: error.message, code: 'environment_locked' });
      }
      // Warnings (a service under the webhook receiver's name) are asked when the Blueprint is launched.
      for (const { message, code } of (await checkBlueprintResources(pool, environment, resources)).blockers) {
        blockers.push({ error: message, code });
      }
      const setup = blueprintSetup(blueprintId, resources);
      return {
        blueprint, requestId, resources, canLaunch: blockers.length === 0, blockers,
        // With the values the launch stores in its secrets once the database exists.
        cost: blueprintCost(blueprintCostResources(blueprintId, resources), environment.region),
        ...(setup ? { setup } : {}),
      };
    },

    async launchBlueprint(environmentId: string, input: unknown): Promise<BlueprintLaunchResponse> {
      if (typeof scope === 'string') throw new AuthorizationError('Authentication is required.', 401);
      const { body, confirmed } = splitConfirmOverrides(input);
      const { blueprintId, params, requestId, confirmPublicAccess, expectedDigest } = parseBlueprintLaunchRequest(body);
      const blueprint = getBlueprintDefinition(blueprintId)!;
      const expanded = expandBlueprint(blueprintId, params, requestId);
      // A new Public service needs the explicit confirmation, as for a Deploy.
      authorizePublicAccess({ wasPublic: false, isPublic: blueprintHasPublicService(expanded), confirmPublicAccess });
      const paramsHash = createHash('sha256').update(JSON.stringify({ blueprintId, version: blueprint.version, params })).digest('hex');
      // Its application image is pinned to a digest now, after the Environment was found for the account.
      const launchImage = blueprintLaunchImage(blueprintId, expanded);
      let imageDeploy: ImageForDeploy | null = null;
      if (launchImage) {
        await findEnvironment(pool, scope, environmentId);
        // A repeated request (its first answer was lost) is answered from the launch it made, before any
        // registry is asked: a registry that is down now cannot make it say nothing was created.
        const earlier = await replayedLaunch(pool, environmentId, requestId, paramsHash);
        if (earlier) return earlier;
        imageDeploy = await resolveBlueprintImage(launchImage.reference, imageResolver, expectedDigest);
      }
      return transaction(pool, async client => {
        const environment = await findEnvironment(client, scope, environmentId, 'FOR UPDATE OF e FOR SHARE OF ct');
        assertActor();
        const previous = await replayedLaunch(client, environmentId, requestId, paramsHash);
        if (previous) return previous;
        if (environment.disconnected) {
          throw new BlueprintError('target_disconnected', 'Connect the project before launching a Blueprint.', 409);
        }
        await assertUnlocked(client, organizationId, environmentId, undefined, false, confirmed);
        await lockBlueprintResources(client, environment, expanded);
        const { blockers: [blocker], warnings } = await checkBlueprintResources(client, environment, expanded);
        if (blocker) throw blocker;
        const { costConfirmationUsd } = await readInstallSettings(client);
        const acceptedOverrides = requireOverrides(confirmed, [...warnings, costConfirmationWarning(
          blueprintCostResources(blueprintId, expanded).map(({ resourceType, spec }) => ({ before: null, after: { resourceType, spec } })),
          environment.region, costConfirmationUsd,
        )]).map(warning => warning.code);

        const resources: ManagedResource[] = [];
        for (const { resourceType, spec } of expanded) {
          const driver = 'computeDriver' in spec ? spec.computeDriver : null;
          const { rows: [resource] } = await client.query<ManagedResource>(`INSERT INTO managed_resources
            (organization_id, environment_id, resource_type, name, compute_driver, spec, status)
            VALUES ($1, $2, $3, $4, $5, $6, 'pending') RETURNING ${resourceColumns}`,
          [organizationId, environmentId, resourceType, spec.name, driver, spec]);
          resources.push(resource);
        }
        const change = await insertChange(client, environment, resources[0], 'plan_apply');
        // The change sets up its first resource, the main service: the image deploys once it is set up.
        if (imageDeploy && resources[0].name !== launchImage?.serviceName) {
          // The change sets up only its first resource; an image of another one would never deploy, while the sheet says it does.
          throw new Error('Unreachable: a Blueprint image belongs to its first resource, its main service.');
        }
        const firstImage = imageDeploy ? await carryBlueprintImage(client, organizationId, change.id, environment, imageDeploy, actorName) : null;
        const { rows: [{ id: launchId }] } = await client.query<{ id: string }>(`
          INSERT INTO blueprint_launches
            (organization_id, environment_id, blueprint_id, blueprint_version, request_id, params_hash, structural_change_id, actor)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [organizationId, environmentId, blueprintId, blueprint.version, requestId, paramsHash, change.id, actorName]);
        for (const [ordinal, resource] of resources.entries()) {
          await client.query(`INSERT INTO blueprint_launch_resources
            (organization_id, environment_id, launch_id, managed_resource_id, resource_key, ordinal)
            VALUES ($1, $2, $3, $4, $5, $6)`, [organizationId, environmentId, launchId, resource.id, expanded[ordinal].key, ordinal]);
        }
        await enqueue(client, boss, change, 'plan');
        await appendAudit(client, environment, change, actorName, 'blueprint_launch', 'queued', {
          launchId, blueprintId, blueprintVersion: blueprint.version, requestId, resourceIds: resources.map(resource => resource.id),
          ...(firstImage ? { firstImage: { image: firstImage.image, imageReference: firstImage.imageReference, promote: firstImage.promote } } : {}),
          ...(acceptedOverrides.length ? { acceptedOverrides } : {}),
        });
        // Read again: the first image was written onto the change after it was inserted.
        return { launchId, change: firstImage ? await findChange(client, scope, change.id) : change, resources, replayed: false };
      }, requestQueue(environmentId));
    },
  };
}
