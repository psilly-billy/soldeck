import { classifySystemResource, type SystemResourceConfig } from '../../core/src/system-resources';
import { hiddenTargetsOf, refuseHidden } from './project-reach';
import { systemResourceConfig } from './state-location';
import { randomUUID } from 'node:crypto';
import type { ActorContext } from '../../core/src/actor';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { CloudTargetNotFound, isCompleteArchitectureCoverage, type CloudTarget, type ProjectArchitecture } from '@soldeck/core';
import { lockBucketProject } from './buckets';
import { queuedBehindChanges, waitBrieflyForLocks, type ChangeQueueScope } from './change-queue';
import { knownEnvironmentIds, managedScheduleNames } from './physical-ownership';
import { installOwnershipContext, recordInstallConflict } from './install-identity';
import { classifyResourceOwnership, SOLDECK_INSTALL_LABEL_KEY } from '../../core/src/install-identity';
import { appendDiscoveryAudit } from './discovery-audit';
import { markDeletedOutside } from './project-deletion';
import type { GoogleProjectLifecycle } from '../../core/src/project-deletion';
import { finalizeDiscoverySnapshot } from './discovery-snapshots';
import { readProjectArchitecture, saveProjectArchitecture } from './project-architecture';
import {
  assertStructuralMutationAllowed,
  ExternalResourceNotFound,
  FOREIGN_INSTALL_METADATA_KEY,
  FOREIGN_INSTALL_METADATA_VALUE,
  foreignInstallMarker,
  INSTALL_ID_METADATA_KEY,
  INSTALL_REASON_METADATA_KEY,
  MANAGEABLE_RESOURCE_TYPES,
  UNRECORDED_ENVIRONMENT_METADATA_VALUE,
  gcpConsoleUrl,
  hasSoldeckOwnershipLabels,
  SOLDECK_ENV_LABEL_KEY,
  type DiscoveredExternalResource,
  type DiscoveryPhase,
  type DiscoveryRun,
  type ExternalResourceScan,
  type InventoryCoverage,
  type ExternalResource,
  type DiscoveryScanContext,
  type ExternalResourceDiscoveryPort,
  type ExternalResourceObservation,
  type ObserveResourceOptions,
  type ExternalResourceType,
  type StructuralMutationType,
} from '../../core/src/external-resources';

export const EXTERNAL_RESOURCE_DISCOVERY_QUEUE = 'discover-external-resources';

export const PROJECT_ARCHITECTURE_DISCOVERY_QUEUE = 'discover-project-architecture';

export interface DiscoveryJobPayload {
  organizationId: string;
  cloudTargetId: string;
  discoveryId: string;
}

export interface DiscoveryRequestResult {
  discoveryId: string;
  cloudTargetId: string;
  status: 'queued';
}

export interface CloudTargetDiscoverySummary {
  id: string;
  organizationId: string;
  projectId: string;
  displayName: string;
  defaultRegion: string;
  status: CloudTarget['status'];
  lastDiscoveredAt: string | null;
}

interface ExternalResourceRow {
  id: string;
  organizationId: string;
  cloudTargetId: string;
  projectId: string;
  cloudTargetDisplayName: string;
  resourceType: ExternalResourceType;
  nativeName: string;
  region: string;
  status: string;
  metadata: Record<string, unknown> | null;
  lastSyncedAt: Date | string;
}

interface CloudTargetRow extends CloudTarget {
  disconnectedAt?: Date | null;
  lastDiscoveredAt: Date | string | null;
}

const cloudTargetColumns = `id, organization_id AS "organizationId", project_id AS "projectId",
  display_name AS "displayName", default_region AS "defaultRegion", status, diagnostics,
  last_discovered_at AS "lastDiscoveredAt"`;

const externalResourceSelect = `
  SELECT
    er.id,
    er.organization_id AS "organizationId",
    er.cloud_target_id AS "cloudTargetId",
    ct.project_id AS "projectId",
    ct.display_name AS "cloudTargetDisplayName",
    er.resource_type AS "resourceType",
    er.native_name AS "nativeName",
    er.region,
    er.status,
    er.metadata,
    er.last_synced_at AS "lastSyncedAt"
  FROM external_resources er
  INNER JOIN cloud_targets ct
    ON ct.organization_id = er.organization_id
   AND ct.id = er.cloud_target_id
   AND (er.resource_type <> 'service' OR NOT EXISTS (
     SELECT 1 FROM managed_resources mr WHERE mr.released_at IS NULL AND mr.adoption IS NOT NULL
       AND mr.adoption #>> '{identity,projectId}' = ct.project_id
       AND mr.adoption #>> '{identity,region}' = er.region
       AND mr.adoption #>> '{identity,nativeName}' = er.native_name
   ))
`;

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toExternalResource(row: ExternalResourceRow, systemConfig: SystemResourceConfig): ExternalResource {
  const labels = row.metadata && typeof row.metadata.labels === 'object' ? row.metadata.labels as Record<string, unknown> : null;
  const system = classifySystemResource({
    projectId: row.projectId, kind: row.resourceType, name: row.nativeName, labels,
    holdsSoldeckState: row.metadata?.holdsSoldeckState === true,
  }, systemConfig);
  const foreignInstall = foreignInstallMarker(row.metadata);
  return {
    ...(system ? { system } : {}),
    ...(foreignInstall ? { foreignInstall } : {}),
    id: row.id,
    organizationId: row.organizationId,
    cloudTargetId: row.cloudTargetId,
    projectId: row.projectId,
    cloudTargetDisplayName: row.cloudTargetDisplayName,
    resourceType: row.resourceType,
    nativeName: row.nativeName,
    region: row.region,
    status: row.status,
    metadata: row.metadata ?? {},
    ownership: 'external',
    consoleUrl: gcpConsoleUrl(row.projectId, row.region, row.resourceType, row.nativeName),
    lastSyncedAt: toIsoString(row.lastSyncedAt),
  };
}

export async function discoveryTransaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * `discoveryTransaction` for a transaction started by a request: it answers `waiting_for_change`
 * for `scope` instead of blocking on a project row a running change holds (change-queue.ts).
 */
export function requestedDiscoveryTransaction<T>(pool: Pool, scope: ChangeQueueScope,
  run: (client: PoolClient) => Promise<T>): Promise<T> {
  return queuedBehindChanges(pool, scope, () => discoveryTransaction(pool, async client => {
    await waitBrieflyForLocks(client);
    return run(client);
  }));
}

export { appendDiscoveryAudit };

export async function ensureDiscoveryQueue(boss: PgBoss): Promise<void> {
  await boss.createQueue(EXTERNAL_RESOURCE_DISCOVERY_QUEUE);
  await boss.createQueue(PROJECT_ARCHITECTURE_DISCOVERY_QUEUE);
}

type StoredDiscoveryPhase = DiscoveryPhase & { jobId?: string };
type StoredInventoryPhase = DiscoveryRun['inventory'] & { jobId?: string };

/** What the last finished inventory read of a project left unread (`readInventoryCoverage`). */
export interface InventoryCoverageSummary {
  discoveryId: string;
  status: 'succeeded' | 'partial' | 'failed';
  completedAt: string | null;
  /** The phase's own sentence when the whole read failed. */
  errorMessage: string | null;
  /** Every coverage entry that is not complete, in the order the sync wrote them. */
  gaps: InventoryCoverage[];
}

const terminalDiscoveryJobStates = new Set(['failed', 'cancelled', 'expired', 'completed']);
const nonterminalDiscoveryStatuses = new Set(['queued', 'running']);

function stripPhaseJobId<T extends StoredDiscoveryPhase>(phase: T): Omit<T, 'jobId'> {
  const { jobId: _jobId, ...clean } = phase;
  return clean;
}

async function reconcileStuckDiscoveryPhase(
  pool: Pool,
  boss: PgBoss,
  organizationId: string,
  cloudTargetId: string,
  discoveryId: string,
  phase: DiscoveryPhaseName,
  current: StoredDiscoveryPhase,
): Promise<StoredDiscoveryPhase> {
  if (!nonterminalDiscoveryStatuses.has(current.status) || typeof boss.getJobById !== 'function') {
    return current;
  }
  const queueName = phase === 'inventory'
    ? EXTERNAL_RESOURCE_DISCOVERY_QUEUE
    : PROJECT_ARCHITECTURE_DISCOVERY_QUEUE;
  const jobId = current.jobId ?? (phase === 'inventory' ? discoveryId : undefined);
  if (!jobId) return current;
  const job = await boss.getJobById(queueName, jobId);
  if (job && !terminalDiscoveryJobStates.has(job.state)) {
    return current;
  }
  const errorMessage = phase === 'inventory'
    ? 'External Resource discovery failed after retries. Try syncing again.'
    : 'The architecture scan failed after retries. Try syncing again.';
  const updated = await discoveryTransaction(pool, async client => {
    const { rows: [target] } = await client.query<{ project_id: string; disconnected_at: Date | null }>(
      'SELECT project_id, disconnected_at FROM cloud_targets WHERE organization_id = $1 AND id = $2 FOR UPDATE',
      [organizationId, cloudTargetId],
    );
    if (!target) return;
    const { rows: [updated] } = await client.query<{ phase: StoredDiscoveryPhase }>(
      `UPDATE discovery_runs
       SET ${phase} = ${phase} || jsonb_build_object(
         'status', $5::text,
         'errorMessage', $4::text,
         'completedAt', clock_timestamp()
       )
       WHERE organization_id = $1 AND cloud_target_id = $2 AND discovery_id = $3
         AND ${phase}->>'status' IN ('queued', 'running')
       RETURNING ${phase} AS phase`,
      [organizationId, cloudTargetId, discoveryId, target.disconnected_at ? null : errorMessage,
        target.disconnected_at ? 'skipped' : 'failed'],
    );
    if (updated && phase === 'inventory') {
      await finalizeDiscoverySnapshot(client, { organizationId, cloudTargetId, discoveryId }, target.project_id);
      // The guarded UPDATE above matched only while the phase was still queued/running, so this runs once per discovery.
      if (!target.disconnected_at) {
        await appendDiscoveryAudit(client, organizationId, cloudTargetId, 'discovery worker', 'discovered', 'failed',
          { projectId: target.project_id, discoveryId, errorMessage });
      }
    }
    return updated;
  });
  if (updated) return updated.phase;
  const { rows: [latest] } = await pool.query<{ phase: StoredDiscoveryPhase }>(
    `SELECT ${phase} AS phase FROM discovery_runs
     WHERE organization_id = $1 AND cloud_target_id = $2 AND discovery_id = $3`,
    [organizationId, cloudTargetId, discoveryId],
  );
  return latest?.phase ?? current;
}

export async function reconcileExhaustedDiscoveryJobs(pool: Pool, boss: PgBoss, signal?: AbortSignal) {
  const { rows } = await pool.query<DiscoveryJobPayload & {
    inventory: StoredInventoryPhase; architecture: StoredDiscoveryPhase;
  }>(`
    SELECT organization_id AS "organizationId", cloud_target_id AS "cloudTargetId",
      discovery_id AS "discoveryId", inventory, architecture
    FROM discovery_runs
    WHERE inventory->>'status' IN ('queued', 'running') OR architecture->>'status' IN ('queued', 'running')
  `);
  for (const run of rows) {
    signal?.throwIfAborted();
    for (const phase of ['inventory', 'architecture'] as const) {
      await reconcileStuckDiscoveryPhase(pool, boss, run.organizationId, run.cloudTargetId, run.discoveryId, phase, run[phase]);
    }
  }
}

export async function enqueueDiscoveryRun(client: PoolClient, boss: PgBoss, organizationId: string, cloudTargetId: string) {
  const discoveryId = randomUUID();
  const architectureJobId = randomUUID();
  const queued: DiscoveryPhase = { status: 'queued', startedAt: null, completedAt: null, errorMessage: null };
  await client.query(
    'INSERT INTO discovery_runs (organization_id, cloud_target_id, discovery_id, inventory, architecture) VALUES ($1, $2, $3, $4, $5)',
    [
      organizationId,
      cloudTargetId,
      discoveryId,
      { ...queued, jobId: discoveryId, coverage: [] },
      { ...queued, jobId: architectureJobId },
    ],
  );
  const payload: DiscoveryJobPayload = { organizationId, cloudTargetId, discoveryId };
  const db = { executeSql: (sql: string, values?: unknown[]) => client.query(sql, values) };
  const inventoryJob = await boss.send(EXTERNAL_RESOURCE_DISCOVERY_QUEUE, payload, { id: discoveryId, db });
  const architectureJob = await boss.send(PROJECT_ARCHITECTURE_DISCOVERY_QUEUE, payload, { id: architectureJobId, db });
  if (!inventoryJob || !architectureJob) throw new Error('Discovery could not be queued.');
  return discoveryId;
}

export function externalResources(pool: Pool, boss: PgBoss, scope: string | ActorContext) {
  const organizationId = typeof scope === 'string' ? scope : scope.organizationId;
  /** Projects the signed-in account cannot reach are left out of every list (project-reach.ts). */
  const hidden = hiddenTargetsOf(scope);
  const actorName = typeof scope === 'string' ? 'local operator' : scope.actor;
  /** A row of a project the account cannot reach ends exactly like an id that names nothing (docs/adr/0006). */
  const projectMissing = () => new CloudTargetNotFound('Project not found.');
  const resourceMissing = () => new ExternalResourceNotFound('External Resource not found.');
  return {
    async requestDiscovery(cloudTargetId: string): Promise<DiscoveryRequestResult> {
      await refuseHidden(pool, scope, cloudTargetId, projectMissing);
      await ensureDiscoveryQueue(boss);
      // Asked for by a request (a signed-in actor): never blocks silently behind a running change.
      const start = <T>(run: (client: PoolClient) => Promise<T>) => typeof scope === 'string'
        ? discoveryTransaction(pool, run) : requestedDiscoveryTransaction(pool, { organizationId, cloudTargetId, hiddenCloudTargetIds: hidden }, run);
      return start(async client => {
        const { rows: [target] } = await client.query<CloudTargetRow>(
          `SELECT ${cloudTargetColumns} FROM cloud_targets
           WHERE organization_id = $1 AND id = $2 AND disconnected_at IS NULL
           FOR UPDATE`,
          [organizationId, cloudTargetId],
        );
        if (!target) {
          throw new CloudTargetNotFound('Project not found.');
        }

        const discoveryId = await enqueueDiscoveryRun(client, boss, organizationId, cloudTargetId);

        await appendDiscoveryAudit(client, organizationId, cloudTargetId, actorName, 'discovery_requested', 'queued', {
          discoveryId,
          projectId: target.projectId,
        });

        return { discoveryId, cloudTargetId, status: 'queued' as const };
      });
    },

    async readDiscoveryRun(cloudTargetId: string, discoveryId: string): Promise<DiscoveryRun> {
      // The run is looked up within its project: a project hidden from the account has no runs to show.
      await refuseHidden(pool, scope, cloudTargetId, () => new CloudTargetNotFound('Discovery run not found.'));
      const { rows: [run] } = await pool.query<{
        discoveryId: string;
        cloudTargetId: string;
        requestedAt: Date | string;
        inventory: StoredInventoryPhase;
        architecture: StoredDiscoveryPhase;
      }>(
        `SELECT dr.discovery_id AS "discoveryId", dr.cloud_target_id AS "cloudTargetId",
           dr.requested_at AS "requestedAt", dr.inventory, dr.architecture
         FROM discovery_runs dr JOIN cloud_targets ct
           ON (ct.organization_id, ct.id) = (dr.organization_id, dr.cloud_target_id)
         WHERE dr.organization_id = $1 AND dr.cloud_target_id = $2 AND dr.discovery_id = $3
           AND ct.disconnected_at IS NULL`,
        [organizationId, cloudTargetId, discoveryId],
      );
      if (!run) throw new CloudTargetNotFound('Discovery run not found.');
      const [inventory, architecture] = await Promise.all([
        reconcileStuckDiscoveryPhase(pool, boss, organizationId, cloudTargetId, discoveryId, 'inventory', run.inventory),
        reconcileStuckDiscoveryPhase(pool, boss, organizationId, cloudTargetId, discoveryId, 'architecture', run.architecture),
      ]);
      return {
        discoveryId: run.discoveryId,
        cloudTargetId: run.cloudTargetId,
        requestedAt: toIsoString(run.requestedAt),
        inventory: stripPhaseJobId(inventory as StoredInventoryPhase),
        architecture: stripPhaseJobId(architecture),
      };
    },

    /**
     * What the last finished inventory read of this project left unread: its status and every
     * coverage entry that is not complete (an API that is off, a refused listing, a region closed
     * by a location policy…). Null before the first finished sync. A superseded run (`skipped`) is
     * not one: the newer run's answer counts. Same rules as the list: a hidden project is "not found".
     */
    async readInventoryCoverage(cloudTargetId: string): Promise<InventoryCoverageSummary | null> {
      await refuseHidden(pool, scope, cloudTargetId, projectMissing);
      const { rows: [run] } = await pool.query<{ discoveryId: string; inventory: StoredInventoryPhase }>(
        `SELECT dr.discovery_id AS "discoveryId", dr.inventory
         FROM discovery_runs dr JOIN cloud_targets ct
           ON (ct.organization_id, ct.id) = (dr.organization_id, dr.cloud_target_id)
         WHERE dr.organization_id = $1 AND dr.cloud_target_id = $2 AND ct.disconnected_at IS NULL
           AND dr.inventory->>'status' IN ('succeeded', 'partial', 'failed')
         ORDER BY dr.requested_at DESC, dr.discovery_id DESC LIMIT 1`,
        [organizationId, cloudTargetId],
      );
      if (!run) {
        // A project that does not exist (or is disconnected) ends exactly as a hidden one: not found.
        const { rowCount } = await pool.query(
          'SELECT 1 FROM cloud_targets WHERE organization_id = $1 AND id = $2 AND disconnected_at IS NULL',
          [organizationId, cloudTargetId],
        );
        if (!rowCount) throw projectMissing();
        return null;
      }
      const coverage = Array.isArray(run.inventory.coverage) ? run.inventory.coverage : [];
      return {
        discoveryId: run.discoveryId,
        status: run.inventory.status as InventoryCoverageSummary['status'],
        completedAt: run.inventory.completedAt ?? null,
        errorMessage: run.inventory.errorMessage ?? null,
        gaps: coverage.filter(entry => entry.status !== 'complete').map(entry => ({
          resourceType: entry.resourceType, scope: entry.scope, status: entry.status, count: entry.count, message: entry.message ?? null,
          // An API that is off: which one, and the command that turns it on (stored from this version on).
          ...(typeof entry.service === 'string' && { service: entry.service }),
          ...(typeof entry.enableCommand === 'string' && { enableCommand: entry.enableCommand }),
        })),
      };
    },

    async readArchitecture(cloudTargetId: string): Promise<ProjectArchitecture | null> {
      await refuseHidden(pool, scope, cloudTargetId, projectMissing);
      const architecture = await readProjectArchitecture(pool, organizationId, cloudTargetId);
      if (!architecture) return architecture;
      // Mark Soldeck's own buckets and Cloud Run services at read time; the snapshot itself is not changed.
      const config = await systemResourceConfig(pool, { hiddenCloudTargetIds: hidden });
      return {
        ...architecture,
        nodes: architecture.nodes.map(node => {
          const kind = node.kind === 'bucket' ? 'bucket' : node.kind === 'cloud-run' ? 'service' : null;
          if (!kind) return node;
          const system = classifySystemResource({ projectId: architecture.projectId, kind, name: node.name }, config);
          return system ? { ...node, system } : node;
        }),
      };
    },

    async listForCloudTarget(cloudTargetId: string): Promise<ExternalResource[]> {
      await refuseHidden(pool, scope, cloudTargetId, projectMissing);
      const targetCheck = await pool.query(
        `SELECT 1 FROM cloud_targets
         WHERE organization_id = $1 AND id = $2 AND disconnected_at IS NULL`,
        [organizationId, cloudTargetId],
      );
      if (!targetCheck.rowCount) {
        throw new CloudTargetNotFound('Project not found.');
      }

      const { rows } = await pool.query<ExternalResourceRow>(
        `${externalResourceSelect}
         WHERE er.organization_id = $1
           AND er.cloud_target_id = $2
           AND ct.disconnected_at IS NULL
         ORDER BY er.resource_type, er.native_name, er.id`,
        [organizationId, cloudTargetId],
      );
      const config = await systemResourceConfig(pool, { hiddenCloudTargetIds: hidden });
      return rows.map(row => toExternalResource(row, config));
    },

    async listAll(): Promise<ExternalResource[]> {
      const { rows } = await pool.query<ExternalResourceRow>(
        `${externalResourceSelect}
         WHERE er.organization_id = $1
           AND ct.disconnected_at IS NULL
           AND NOT (ct.id = ANY($2::uuid[]))
         ORDER BY ct.display_name, er.resource_type, er.native_name, er.id`,
        [organizationId, hidden],
      );
      const config = await systemResourceConfig(pool, { hiddenCloudTargetIds: hidden });
      return rows.map(row => toExternalResource(row, config));
    },

    async listCloudTargets(): Promise<CloudTargetDiscoverySummary[]> {
      const { rows } = await pool.query<CloudTargetRow>(
        `SELECT ${cloudTargetColumns} FROM cloud_targets
         WHERE organization_id = $1 AND disconnected_at IS NULL AND NOT (id = ANY($2::uuid[]))
         ORDER BY display_name, id`,
        [organizationId, hidden],
      );
      return rows.map(row => ({
        id: row.id,
        organizationId: row.organizationId,
        projectId: row.projectId,
        displayName: row.displayName,
        defaultRegion: row.defaultRegion,
        status: row.status,
        lastDiscoveredAt: row.lastDiscoveredAt ? toIsoString(row.lastDiscoveredAt) : null,
      }));
    },

    async getById(resourceId: string): Promise<ExternalResource> {
      await refuseHidden(pool, scope, resourceId, resourceMissing);
      const { rows: [row] } = await pool.query<ExternalResourceRow>(
        `${externalResourceSelect}
         WHERE er.organization_id = $1
           AND er.id = $2
           AND ct.disconnected_at IS NULL`,
        [organizationId, resourceId],
      );
      if (!row) {
        throw new ExternalResourceNotFound('External Resource not found.');
      }
      return toExternalResource(row, await systemResourceConfig(pool, { hiddenCloudTargetIds: hidden }));
    },

    async observe(
      resourceId: string,
      discoveryPort: ExternalResourceDiscoveryPort,
      options?: ObserveResourceOptions,
    ): Promise<ExternalResourceObservation> {
      await refuseHidden(pool, scope, resourceId, resourceMissing);
      const { rows: [row] } = await pool.query<ExternalResourceRow>(
        `${externalResourceSelect}
         WHERE er.organization_id = $1
           AND er.id = $2
           AND ct.disconnected_at IS NULL`,
        [organizationId, resourceId],
      );
      if (!row) {
        throw new ExternalResourceNotFound('External Resource not found.');
      }
      const resource = toExternalResource(row, await systemResourceConfig(pool, { hiddenCloudTargetIds: hidden }));

      const { rows: [target] } = await pool.query<CloudTargetRow>(
        `SELECT ${cloudTargetColumns} FROM cloud_targets
         WHERE organization_id = $1 AND id = $2 AND disconnected_at IS NULL`,
        [organizationId, resource.cloudTargetId],
      );
      if (!target) {
        throw new CloudTargetNotFound('Project not found.');
      }

      const observation = await discoveryPort.observeExternalResource(target, resource, options);
      return {
        ...observation,
        resourceId: resource.id,
        resourceType: resource.resourceType,
        nativeName: resource.nativeName,
        region: resource.region,
        ownership: 'external',
        consoleUrl: resource.consoleUrl,
      };
    },

    async attemptStructuralMutation(
      resourceId: string,
      mutationType: StructuralMutationType | string,
    ): Promise<never> {
      const resource = await this.getById(resourceId);
      try {
        assertStructuralMutationAllowed(resource.ownership, mutationType);
      } catch (error) {
        await discoveryTransaction(pool, async client => {
          await appendDiscoveryAudit(
            client,
            organizationId,
            resource.cloudTargetId,
            'guardrail policy engine',
            'structural_mutation_blocked',
            'rejected',
            {
              resourceId: resource.id,
              resourceType: resource.resourceType,
              nativeName: resource.nativeName,
              ownership: resource.ownership,
              mutationType,
              reason: error instanceof Error ? error.message : 'Structural mutation blocked.',
            },
          );
        });
        throw error;
      }
      throw new Error('Unreachable: External Resource mutation must be rejected.');
    },
  };
}

type DiscoveryPhaseName = 'inventory' | 'architecture';

function runKeys({ organizationId, cloudTargetId, discoveryId }: DiscoveryJobPayload) {
  return [organizationId, cloudTargetId, discoveryId];
}

async function startPhase(pool: Pool, payload: DiscoveryJobPayload, phase: DiscoveryPhaseName) {
  return discoveryTransaction(pool, async client => {
    const keys = runKeys(payload);
    const { rows: [target] } = await client.query<CloudTargetRow>(
      `SELECT ${cloudTargetColumns}, disconnected_at AS "disconnectedAt" FROM cloud_targets
       WHERE organization_id = $1 AND id = $2 FOR UPDATE`, keys.slice(0, 2),
    );
    if (!target) return;
    if (target.disconnectedAt) {
      const skipped = await client.query(
        `UPDATE discovery_runs SET ${phase} = ${phase} || jsonb_build_object(
           'status', 'skipped', 'completedAt', clock_timestamp())
         WHERE (organization_id, cloud_target_id, discovery_id) = ($1, $2, $3)
           AND ${phase}->>'status' IN ('queued', 'running')`, keys,
      );
      if (skipped.rowCount && phase === 'inventory') await finalizeDiscoverySnapshot(client, payload, target.projectId);
      return;
    }
    const started = await client.query(
      `UPDATE discovery_runs SET ${phase} = ${phase} || jsonb_build_object(
         'status', 'running', 'startedAt', COALESCE(${phase}->>'startedAt', clock_timestamp()::text)::timestamptz)
       WHERE (organization_id, cloud_target_id, discovery_id) = ($1, $2, $3)
         AND ${phase}->>'status' IN ('queued', 'running')`, keys,
    );
    if (started.rowCount) return target;
  });
}

async function finishPhase(
  pool: Pool,
  payload: DiscoveryJobPayload,
  target: CloudTarget,
  phase: DiscoveryPhaseName,
  result: Pick<DiscoveryPhase, 'status' | 'errorMessage'> & { coverage?: ExternalResourceScan['coverage'] },
  persist?: (client: PoolClient, suppressed: Set<string>) => Promise<void>,
  auditFailure?: (client: PoolClient) => Promise<void>,
  snapshotResources?: ExternalResourceScan['resources'],
) {
  await discoveryTransaction(pool, async client => {
    const keys = runKeys(payload);
    if (phase === 'inventory') await lockBucketProject(client, target.projectId);
    const { rows: [lockedTarget] } = await client.query<{ connected: boolean }>(
      `SELECT disconnected_at IS NULL AS connected FROM cloud_targets WHERE organization_id = $1 AND id = $2
         AND project_id = $3 FOR UPDATE`,
      [payload.organizationId, payload.cloudTargetId, target.projectId],
    );
    if (!lockedTarget) return;
    const { rows: [run] } = await client.query<{ superseded: boolean; startedAt: string }>(
      `SELECT EXISTS (
        SELECT 1 FROM discovery_runs newer
        WHERE (newer.organization_id, newer.cloud_target_id) = (dr.organization_id, dr.cloud_target_id)
          AND (newer.requested_at, newer.discovery_id) > (dr.requested_at, dr.discovery_id)
          AND newer.${phase}->>'status' IN ('succeeded', 'partial')
       ) AS superseded, dr.${phase}->>'startedAt' AS "startedAt"
       FROM discovery_runs dr
       WHERE organization_id = $1 AND cloud_target_id = $2 AND discovery_id = $3
         AND ${phase}->>'status' = 'running' FOR UPDATE`,
      keys,
    );
    if (!run) return;
    const skipped = !lockedTarget.connected || Boolean(persist && run.superseded);
    const completed = skipped ? { ...result, status: 'skipped', errorMessage: null } : result;
    await client.query(
      `UPDATE discovery_runs SET ${phase} = ${phase} || $4::jsonb || jsonb_build_object('completedAt', clock_timestamp())
       WHERE organization_id = $1 AND cloud_target_id = $2 AND discovery_id = $3`,
      [...keys, completed],
    );
    const suppressed = new Set<string>();
    if (!skipped && phase === 'inventory' && snapshotResources?.some(item => item.resourceType === 'bucket')) {
      const { rows } = await client.query<{ bucketName: string }>(
        `SELECT bucket_name AS "bucketName" FROM bucket_discovery_tombstones
          WHERE project_id = $1 AND deleted_at >= $2::timestamptz`, [target.projectId, run.startedAt]);
      for (const { bucketName } of rows) suppressed.add(bucketName);
    }
    if (phase === 'inventory') await finalizeDiscoverySnapshot(client, payload, target.projectId,
      snapshotResources?.filter(item => item.resourceType !== 'bucket' || !suppressed.has(item.nativeName)));
    if (!skipped && persist) await persist(client, suppressed);
    if (!skipped && auditFailure) await auditFailure(client);
  });
}

/** When Google created a discovered resource (Secret Manager `createTime`, Cloud Storage `timeCreated`), or null. */
function createdAtOf(metadata: Record<string, unknown> | null | undefined): string | null {
  const value = metadata?.createTime ?? metadata?.timeCreated;
  return typeof value === 'string' && value ? value : null;
}

/**
 * Discovery's view of Soldeck-labelled resources, through the one ownership rule
 * (`classifyResourceOwnership`): this install's own resources stay out of the External list, as
 * before. Another install's are kept, flagged (`metadata.soldeckInstall = 'other'`), so they are
 * shown read-only and every change to them is refused. A resource with this install's
 * `soldeck-install` label but an environment this install has no record of is kept read-only as
 * `this_unrecorded` (an admin can claim it later).
 *
 * A resource labelled with one of this install's environments but another install's id means this
 * database is a copy of that install's: the environment's conflict is recorded (round 14).
 */
export async function classifySoldeckLabelled<T extends DiscoveredExternalResource>(
  db: Pool | PoolClient, resources: readonly T[], options: { projectId?: string } = {},
): Promise<T[]> {
  const labelsOf = (resource: T) => {
    const labels = resource.metadata?.labels;
    return labels && typeof labels === 'object' && !Array.isArray(labels) ? labels as Record<string, unknown> : undefined;
  };
  const labelled = resources.filter(resource => hasSoldeckOwnershipLabels(labelsOf(resource)) ||
    typeof labelsOf(resource)?.[SOLDECK_INSTALL_LABEL_KEY] === 'string');
  if (!labelled.length) return [...resources];
  const envs = labelled.flatMap(resource => {
    const env = labelsOf(resource)?.[SOLDECK_ENV_LABEL_KEY];
    return typeof env === 'string' ? [env.toLowerCase()] : [];
  });
  const context = { ...await installOwnershipContext(db), knownEnvironmentIds: await knownEnvironmentIds(db, envs) };
  // A labelled service this install adopted (a "This is mine" claim keeps the original labels; adoption
  // never relabels) is this install's managed resource now: it leaves the external list for good.
  const adopted = new Set<string>();
  if (options.projectId && labelled.some(resource => resource.resourceType === 'service')) {
    const { rows } = await db.query<{ key: string }>(`SELECT (adoption #>> '{identity,region}') || '/' ||
        (adoption #>> '{identity,nativeName}') AS key
      FROM managed_resources WHERE released_at IS NULL AND adoption IS NOT NULL
        AND adoption #>> '{identity,projectId}' = $1`, [options.projectId]);
    for (const row of rows) adopted.add(row.key);
  }
  const kept: T[] = [];
  for (const resource of resources) {
    if (!labelled.includes(resource)) {
      kept.push(resource);
      continue;
    }
    if (resource.resourceType === 'service' && adopted.has(`${resource.region}/${resource.nativeName}`)) continue;
    const ownership = classifyResourceOwnership(labelsOf(resource), context);
    if (ownership.conflict && ownership.environmentId && ownership.installId) {
      await recordInstallConflict(db, {
        environmentId: ownership.environmentId, kind: 'resource_label', otherInstallId: ownership.installId,
        evidence: { resourceType: resource.resourceType, nativeName: resource.nativeName, region: resource.region },
        // A label is no sign that the other install still runs (labels stay after it stops); a
        // resource Google created recently with its label is (LIVE_INSTALL_WINDOW_HOURS).
        seenRunningAt: createdAtOf(resource.metadata),
      });
    }
    if (ownership.owner === 'this_install' && ownership.reason !== 'install_label_matches_unrecorded_environment') continue;
    const value = ownership.owner === 'this_install' ? UNRECORDED_ENVIRONMENT_METADATA_VALUE : FOREIGN_INSTALL_METADATA_VALUE;
    kept.push({ ...resource, metadata: {
      ...resource.metadata, [FOREIGN_INSTALL_METADATA_KEY]: value, [INSTALL_REASON_METADATA_KEY]: ownership.reason,
      ...(ownership.installId ? { [INSTALL_ID_METADATA_KEY]: ownership.installId } : {}),
    } });
  }
  return kept;
}

/**
 * Cloud Scheduler jobs carry no labels, so `classifySoldeckLabelled` cannot tell Soldeck's own. The
 * schedule of a managed Job has one fixed name (`managedJobScheduleName`): a scheduler job with the
 * name Soldeck's records give to a Job in this project is Soldeck's and stays out of the External
 * list (it is shown on that Job). Every other scheduler job was made outside Soldeck and is kept.
 */
export async function dropSoldeckSchedules<T extends DiscoveredExternalResource>(
  db: Pool | PoolClient, resources: readonly T[], projectId: string,
): Promise<T[]> {
  if (!resources.some(resource => resource.resourceType === 'schedule')) return [...resources];
  const own = await managedScheduleNames(db, projectId);
  return resources.filter(resource => resource.resourceType !== 'schedule' || !own.has(resource.nativeName));
}

async function persistInventory(
  client: PoolClient,
  { organizationId, cloudTargetId, discoveryId }: DiscoveryJobPayload,
  target: CloudTarget,
  { resources: scanned, coverage }: ExternalResourceScan,
  status: 'succeeded' | 'partial',
) {
  const discovered = await dropSoldeckSchedules(client,
    await classifySoldeckLabelled(client, scanned, { projectId: target.projectId }), target.projectId);
  const retainedKeys = new Set<string>();
  for (const item of discovered) {
    retainedKeys.add(`${item.resourceType}:${item.region}:${item.nativeName}`);
    await client.query(
      `INSERT INTO external_resources
         (organization_id, cloud_target_id, resource_type, native_name, region, status, metadata, last_synced_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())
       ON CONFLICT (organization_id, cloud_target_id, resource_type, region, native_name)
       DO UPDATE SET
         status = EXCLUDED.status,
         metadata = EXCLUDED.metadata,
         last_synced_at = clock_timestamp()`,
      [
        organizationId,
        cloudTargetId,
        item.resourceType,
        item.nativeName,
        item.region,
        item.status,
        item.metadata ?? {},
      ],
    );
  }

  const existing = await client.query<{ id: string; resource_type: string; region: string; native_name: string }>(
    `SELECT id, resource_type, region, native_name FROM external_resources
     WHERE organization_id = $1 AND cloud_target_id = $2`,
    [organizationId, cloudTargetId],
  );

  const vanishedIds = existing.rows
    .filter(row => !retainedKeys.has(`${row.resource_type}:${row.region}:${row.native_name}`) &&
      coverage.some(entry => entry.resourceType === row.resource_type && entry.status === 'complete' &&
        (entry.scope === row.region || (entry.scope === '*' && row.resource_type !== 'job'))))
    .map(row => row.id);

  let removedCount = 0;
  if (vanishedIds.length > 0) {
    const deleted = await client.query(
      `DELETE FROM external_resources
       WHERE organization_id = $1 AND cloud_target_id = $2 AND id = ANY($3::uuid[])`,
      [organizationId, cloudTargetId, vanishedIds],
    );
    removedCount = deleted.rowCount ?? 0;
  }

  // Detect concrete GCP regions used by discovered resources for informational audit metadata.
  // Never overwrite cloud_targets.default_region: managed deployments and observations rely on
  // the configured target region, and partial or multi-region scans must not redirect them.
  const regionCounts = new Map<string, number>();
  for (const item of discovered) {
    const region = item.region.toLowerCase();
    if (/^[a-z]+-[a-z]+[0-9]+$/.test(region)) {
      regionCounts.set(region, (regionCounts.get(region) ?? 0) + 1);
    }
  }
  const detectedRegions = [...regionCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([region]) => region);

  await client.query(
    `UPDATE cloud_targets
     SET last_discovered_at = clock_timestamp()
     WHERE organization_id = $1 AND id = $2`,
    [organizationId, cloudTargetId],
  );

  await appendDiscoveryAudit(client, organizationId, cloudTargetId, 'discovery worker', 'discovered', status, {
    discoveryId,
    projectId: target.projectId,
    discoveredCount: discovered.length,
    removedCount,
    detectedRegions,
    defaultRegion: target.defaultRegion,
  });
}

export async function runDiscoveryWorker(
  pool: Pool,
  boss: PgBoss,
  discoveryPort: ExternalResourceDiscoveryPort,
  /** `context.syncId`: the sync's `discoveryId`, shared with its inventory scan (the two share their Google reads). */
  discoverArchitecture?: (target: Readonly<CloudTarget>, context: DiscoveryScanContext) => Promise<ProjectArchitecture>,
  /** Whether Google reports the project as deleted. Never throws. Without it, nothing is asked. */
  readProjectLifecycle?: (target: Readonly<CloudTarget>) => Promise<GoogleProjectLifecycle>,
) {
  await ensureDiscoveryQueue(boss);
  await boss.work<DiscoveryJobPayload>(PROJECT_ARCHITECTURE_DISCOVERY_QUEUE, { pollingIntervalSeconds: 1 }, async ([job]) => {
    const target = await startPhase(pool, job.data, 'architecture');
    if (!target) return;
    try {
      if (!discoverArchitecture) {
        await finishPhase(pool, job.data, target, 'architecture', { status: 'skipped', errorMessage: null });
        return;
      }
      const snapshot = await discoverArchitecture(target, { syncId: job.data.discoveryId });
      if (snapshot.projectId !== target.projectId) throw new Error('Architecture scan target mismatch.');
      const status = snapshot.coverage.length && snapshot.coverage.every(isCompleteArchitectureCoverage) ? 'succeeded'
        : snapshot.coverage.some(entry => isCompleteArchitectureCoverage(entry) || entry.status === 'partial') ? 'partial' : 'failed';
      await finishPhase(pool, job.data, target, 'architecture',
        { status, errorMessage: status === 'failed' ? 'The architecture scan could not be completed.' : null },
        status === 'failed' ? undefined : client =>
          saveProjectArchitecture(client, job.data.organizationId, job.data.cloudTargetId, snapshot));
    } catch {
      await finishPhase(pool, job.data, target, 'architecture',
        { status: 'failed', errorMessage: 'The architecture scan could not be completed.' });
    }
  });

  return boss.work<DiscoveryJobPayload>(EXTERNAL_RESOURCE_DISCOVERY_QUEUE, { pollingIntervalSeconds: 1 }, async ([job]) => {
    const { organizationId, cloudTargetId, discoveryId } = job.data;
    const target = await startPhase(pool, job.data, 'inventory');
    if (!target) return;
    if (readProjectLifecycle) {
      const lifecycle = await readProjectLifecycle(target).catch((): GoogleProjectLifecycle => ({ state: 'UNKNOWN', deleteTime: null }));
      if (lifecycle.state === 'DELETE_REQUESTED') {
        // Deleted in Google Cloud outside Soldeck: the project joins the deleted projects and this sync ends quietly.
        await markDeletedOutside(pool, { organizationId, id: cloudTargetId }, lifecycle, 'sync');
        await finishPhase(pool, job.data, target, 'inventory', { status: 'skipped', errorMessage: null });
        return;
      }
    }
    // finishPhase calls this only when it moves this discovery's inventory phase out of 'running', so at most once.
    const auditFailure = (client: PoolClient) => appendDiscoveryAudit(
      client, organizationId, cloudTargetId, 'discovery worker', 'discovered', 'failed',
      { projectId: target.projectId, discoveryId, errorMessage: 'External Resource discovery failed.' },
    );
    let scan: ExternalResourceScan & { snapshotResources?: ExternalResourceScan['resources'] };
    try {
      scan = await discoveryPort.discoverExternalResources(target, { syncId: discoveryId });
    } catch {
      await finishPhase(pool, job.data, target, 'inventory',
        { status: 'failed', errorMessage: 'External Resource discovery failed.' }, undefined, auditFailure);
      return;
    }
    const { resources: discovered, coverage } = scan;
    const locations = coverage.find(entry => entry.resourceType === 'job' && entry.scope === '*');
    const jobRegions = new Set(coverage.filter(entry => entry.resourceType === 'job' && entry.scope !== '*').map(entry => entry.scope));
    // A source that does not report on Cloud Scheduler at all is not incomplete; one that tried and
    // could not read it has a `schedule` entry that is not complete, which the last check catches.
    const allSourcesCovered = MANAGEABLE_RESOURCE_TYPES.every(type => coverage.some(entry => entry.resourceType === type && entry.scope === '*'));
    const complete = allSourcesCovered && locations?.count === jobRegions.size && coverage.every(entry => entry.status === 'complete');
    const status = complete ? 'succeeded'
      : (scan.snapshotResources ?? discovered).length || coverage.some(entry => entry.status === 'complete' || entry.status === 'partial')
        ? 'partial' : 'failed';
    const errorMessage = status === 'failed' ? 'External Resource discovery failed.' : null;
    if (status === 'failed') {
      await finishPhase(pool, job.data, target, 'inventory', { status, coverage, errorMessage }, undefined, auditFailure);
      return;
    }
    await finishPhase(pool, job.data, target, 'inventory', { status, coverage, errorMessage },
      (client, suppressed) => persistInventory(client, job.data, target, {
        resources: discovered.filter(item => item.resourceType !== 'bucket' || !suppressed.has(item.nativeName)), coverage,
      }, status),
      undefined, scan.snapshotResources ?? discovered);
  });
}
