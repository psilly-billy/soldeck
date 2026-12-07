import type { PoolClient } from 'pg';
import {
  MANAGEABLE_RESOURCE_TYPES, gcpConsoleUrl, isManageableResourceType,
  type DiscoveredExternalResource, type ManageableResourceType,
} from '../../core/src/external-resources';
import {
  DRIFT_AUTO_RESOLVE_ACTOR, doneBySoldeckNote, isDoneBySoldeck,
  type DiscoverySnapshot, type DriftChange, type DriftCorrelation, type DriftResourceIdentity, type DriftResourceSnapshot,
  type DriftScopeResult, type JsonValue,
} from '../../core/src/drift-review';
import { appendDiscoveryAudit } from './discovery-audit';
import type { DiscoveryJobPayload } from './external-resources';

/*
 * Outside-change review covers the kinds Soldeck can manage. Cloud Scheduler jobs ("schedule") are
 * listed and can be deleted, but they are not compared between syncs: `finalizeDiscoverySnapshot`
 * leaves them out of the snapshot, so they never become review items.
 */
const configFields: Record<ManageableResourceType, readonly string[]> = {
  service: ['image', 'images', 'ingress', 'serviceAccount', 'concurrency', 'timeout', 'cpu', 'memory',
    'minInstances', 'maxInstances', 'invokerIamDisabled', 'cloudSqlConnections'],
  job: ['image', 'images', 'serviceAccount', 'timeout', 'cpu', 'memory', 'taskCount', 'parallelism',
    'maxRetries', 'cloudSqlConnections'],
  database: ['databaseVersion', 'tier', 'availabilityType', 'diskSizeGb', 'diskAutoresize',
    'backupEnabled', 'pointInTimeRecovery', 'deletionProtection', 'masterInstanceName'],
  secret: ['replication', 'replicaLocations'],
  bucket: ['storageClass', 'versioningEnabled', 'uniformBucketLevelAccess', 'publicAccessPrevention'],
};

export function normalizeDriftResource(projectId: string, resource: DiscoveredExternalResource): DriftResourceSnapshot {
  const { resourceType, region, nativeName, metadata } = resource;
  if (!isManageableResourceType(resourceType)) throw new Error(`A ${resourceType} is not compared between syncs.`);
  const configuration: Record<string, JsonValue> = {};
  for (const field of configFields[resourceType]) {
    const value = metadata[field];
    if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      configuration[field] = value;
    } else if (Array.isArray(value) && value.every(item => typeof item === 'string')) {
      configuration[field] = [...new Set<string>(value)].sort();
    }
  }
  return { identity: { projectId, resourceType, region, nativeName }, configuration, evidence: {} };
}

export function driftIdentityKey({ projectId, resourceType, region, nativeName }: DriftResourceIdentity) {
  return JSON.stringify([projectId, resourceType, region, nativeName]);
}

function configurationKey(resource: DriftResourceSnapshot) {
  return JSON.stringify(Object.entries(resource.configuration).sort(([a], [b]) => a.localeCompare(b)));
}

export function compareDiscoverySnapshots(previous: DiscoverySnapshot | null, current: DiscoverySnapshot) {
  const scopeResults: DriftScopeResult[] = [];
  const changes: DriftChange[] = [];
  const usable = (snapshot: DiscoverySnapshot) =>
    snapshot.inventoryStatus === 'succeeded' || snapshot.inventoryStatus === 'partial';
  const canCompare = previous && usable(previous) && usable(current)
    && previous.projectId === current.projectId && previous.normalizationVersion === current.normalizationVersion
    && current.startedAt && Date.parse(previous.completedAt) < Date.parse(current.startedAt);
  const oldResources = new Map(previous?.resources.map(item => [driftIdentityKey(item.identity), item]));
  const newResources = new Map(current.resources.map(item => [driftIdentityKey(item.identity), item]));
  const keys = new Set([...oldResources.keys(), ...newResources.keys()]);
  const coverage = [...previous?.coverage ?? [], ...current.coverage];
  const correlationsByIdentity = new Map<string, DriftCorrelation[]>();
  if (canCompare && previous) {
    for (const correlation of current.correlations) {
      if (Date.parse(correlation.startedAt) > Date.parse(current.completedAt)
        || (correlation.completedAt && Date.parse(correlation.completedAt) < Date.parse(previous.startedAt ?? previous.completedAt))) continue;
      const key = driftIdentityKey(correlation.resource);
      const group = correlationsByIdentity.get(key) ?? [];
      group.push(correlation);
      correlationsByIdentity.set(key, group);
    }
  }

  for (const resourceType of MANAGEABLE_RESOURCE_TYPES) {
    const scopes = new Set(['*', ...coverage.filter(entry => entry.resourceType === resourceType).map(entry => entry.scope)]);
    if (resourceType === 'job') {
      for (const resource of [...oldResources.values(), ...newResources.values()]) {
        if (resource.identity.resourceType === 'job') scopes.add(resource.identity.region);
      }
    }
    for (const scope of scopes) {
      const complete = (snapshot: DiscoverySnapshot) =>
        snapshot.coverage.some(entry => entry.resourceType === resourceType && entry.scope === scope && entry.status === 'complete');
      const status = !previous && usable(current) && complete(current) ? 'baseline'
        : canCompare && previous && (resourceType !== 'job' || scope !== '*') && complete(previous) && complete(current)
          ? 'compared' : 'unknown';
      scopeResults.push({ resourceType, scope, status });
      if (status !== 'compared') continue;

      for (const changeKey of keys) {
        const before = oldResources.get(changeKey) ?? null;
        const after = newResources.get(changeKey) ?? null;
        const identity = (after ?? before)!.identity;
        const resourceScope = scopes.has(identity.region) ? identity.region : '*';
        if (identity.resourceType !== resourceType || resourceScope !== scope) continue;
        if (before && after && configurationKey(before) === configurationKey(after)) continue;
        const correlations = correlationsByIdentity.get(changeKey) ?? [];
        changes.push({
          changeKey, identity, scope, before, after, correlations,
          kind: !before ? 'added' : !after ? 'removed' : 'changed',
          classification: correlations.length ? 'soldeck_change_possible' : 'out_of_band',
        });
      }
    }
  }
  return { scopeResults, changes };
}

type ManagedIdentity = DriftResourceIdentity & {
  id: string; environmentId: string; adopted: boolean; consoleUrl: string | null; released: boolean; connected: boolean;
};

function withProviderName<T extends DriftResourceIdentity & { consoleUrl?: string | null }>(resource: T): T {
  if (!resource.consoleUrl) return resource;
  const { projectId, region, resourceType, nativeName } = resource;
  const segments = new URL(gcpConsoleUrl(projectId, region, resourceType, 'soldeck-identity-placeholder')).pathname.split('/');
  const nativeIndex = segments.indexOf('soldeck-identity-placeholder');
  try {
    const url = new URL(resource.consoleUrl);
    const actual = url.pathname.split('/');
    if (url.origin === 'https://console.cloud.google.com' && url.searchParams.get('project') === projectId
      && nativeIndex >= 0 && segments.length === actual.length
      && segments.every((part, index) => index === nativeIndex || actual[index] === part)) {
      return { ...resource, nativeName: decodeURIComponent(actual[nativeIndex]) };
    }
  } catch {
    // Older rows can contain an invalid console URL.
  }
  return resource;
}

export async function readManagedDriftIdentities(db: Pick<PoolClient, 'query'>, organizationId: string, cloudTargetId: string) {
  const { rows } = await db.query<ManagedIdentity>(`
    SELECT m.id, m.environment_id AS "environmentId", m.resource_type AS "resourceType",
      COALESCE(m.adoption #>> '{identity,projectId}', ct.project_id) AS "projectId",
      -- Soldeck creates secrets with automatic replication, which discovery records as "global".
      COALESCE(m.adoption #>> '{identity,region}',
        CASE WHEN m.resource_type = 'secret' THEN 'global' ELSE ct.default_region END) AS region,
      COALESCE(m.adoption #>> '{identity,nativeName}', m.name) AS "nativeName",
      m.adoption IS NOT NULL AS adopted, m.console_url AS "consoleUrl",
      m.released_at IS NOT NULL AS released, ct.disconnected_at IS NULL AS connected
    FROM managed_resources m
    JOIN environments e ON (e.organization_id, e.id) = (m.organization_id, m.environment_id)
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE e.organization_id = $1 AND e.cloud_target_id = $2`, [organizationId, cloudTargetId]);
  return rows.map(row => row.adopted ? row : withProviderName(row));
}

async function readCorrelations(
  client: PoolClient, payload: DiscoveryJobPayload, completedAt: string,
): Promise<DriftCorrelation[]> {
  const { organizationId, cloudTargetId, discoveryId } = payload;
  const managed = await readManagedDriftIdentities(client, organizationId, cloudTargetId);
  const { rows } = await client.query<{
    kind: DriftCorrelation['kind']; id: string; status: string; startedAt: Date; completedAt: Date | null;
    resourceId: string | null; environmentId: string | null; resource: (DriftResourceIdentity & { consoleUrl?: string | null }) | null;
  }>(`
    WITH target_environments AS (
      SELECT id FROM environments WHERE organization_id = $1 AND cloud_target_id = $2
    ), executions AS (
      SELECT 'ownership' AS kind, id, status,
        COALESCE((execution_metadata->>'driftMutationStartedAt')::timestamptz, completed_at) AS started, completed_at,
        NULL::uuid AS resource_id, NULL::uuid AS environment_id,
        jsonb_build_object('projectId', project_id, 'resourceType', 'service', 'region', region, 'nativeName', native_name) AS resource
      FROM resource_ownership_changes WHERE organization_id = $1 AND cloud_target_id = $2
        AND execution_metadata @> '{"mutationStarted":true}'
      UNION ALL
      SELECT 'structural', id, status, COALESCE(drift_apply_started_at, confirmed_at), completed_at, resource_id, environment_id, NULL
      FROM structural_changes WHERE organization_id = $1 AND environment_id IN (SELECT id FROM target_environments)
        AND status IN ('applying', 'succeeded', 'failed', 'recovery_required')
      UNION ALL
      SELECT 'deployment', id, status,
        COALESCE(drift_rollout_started_at, CASE WHEN status IN ('succeeded', 'rolled_back') THEN completed_at END),
        completed_at, managed_resource_id, environment_id, NULL
      FROM deployments WHERE organization_id = $1 AND environment_id IN (SELECT id FROM target_environments)
      UNION ALL
      SELECT 'teardown', t.id, t.status, t.confirmed_at, t.completed_at, NULL, t.environment_id, captured.resource
      FROM environment_teardowns t CROSS JOIN LATERAL jsonb_array_elements(t.drift_resource_identities) AS captured(resource)
      WHERE t.organization_id = $1 AND t.environment_id IN (SELECT id FROM target_environments)
      UNION ALL
      SELECT 'operation', o.id, o.status,
        COALESCE(o.drift_execution_started_at, CASE WHEN o.status = 'succeeded' THEN o.completed_at END),
        o.completed_at, CASE WHEN o.ownership = 'managed' THEN o.resource_id END, o.environment_id,
        COALESCE(o.drift_external_identity, CASE WHEN r.id IS NOT NULL THEN
          jsonb_build_object('projectId', t.project_id, 'resourceType', r.resource_type,
            'region', r.region, 'nativeName', r.native_name) END)
      FROM operations o
      JOIN cloud_targets t ON (t.organization_id, t.id) = (o.organization_id, o.cloud_target_id)
      LEFT JOIN external_resources r ON o.ownership = 'external'
        AND (r.organization_id, r.cloud_target_id, r.id) = (o.organization_id, o.cloud_target_id, o.resource_id)
      WHERE o.organization_id = $1 AND o.cloud_target_id = $2
    ), lower_bound AS (
      SELECT previous.requested_at FROM discovery_runs current
      JOIN discovery_runs previous ON (previous.organization_id, previous.cloud_target_id) =
        (current.organization_id, current.cloud_target_id)
        AND (previous.requested_at, previous.discovery_id) < (current.requested_at, current.discovery_id)
      WHERE (current.organization_id, current.cloud_target_id, current.discovery_id) = ($1, $2, $3)
      ORDER BY previous.requested_at DESC, previous.discovery_id DESC LIMIT 1
    )
    SELECT kind, id, status, started AS "startedAt", completed_at AS "completedAt",
      resource_id AS "resourceId", environment_id AS "environmentId", resource
    FROM executions WHERE started <= $4::timestamptz
      AND (completed_at IS NULL OR completed_at >= (SELECT requested_at FROM lower_bound))
    ORDER BY started, kind, id`, [organizationId, cloudTargetId, discoveryId, completedAt]);
  return rows.flatMap(row => {
    // A teardown captured every resource at the project's default region; its secrets are global.
    const captured = row.resource && row.kind === 'teardown' && row.resource.resourceType === 'secret'
      ? { ...row.resource, region: 'global' } : row.resource;
    const identities = captured ? [withProviderName(captured)] : managed.filter(item =>
      item.id === row.resourceId && (!row.environmentId || item.environmentId === row.environmentId));
    return identities.map(({ projectId, resourceType, region, nativeName }) => ({
      kind: row.kind, id: row.id, status: row.status, startedAt: row.startedAt.toISOString(),
      completedAt: row.completedAt?.toISOString() ?? null, resource: { projectId, resourceType, region, nativeName },
    }));
  });
}

const snapshotJson = (alias: string) => `jsonb_build_object(
  'cloudTargetId', ${alias}.cloud_target_id, 'discoveryId', ${alias}.discovery_id, 'projectId', ${alias}.project_id,
  'requestedAt', ${alias}.requested_at, 'startedAt', ${alias}.started_at, 'completedAt', ${alias}.completed_at,
  'inventoryStatus', ${alias}.inventory_status, 'normalizationVersion', ${alias}.normalization_version,
  'coverage', ${alias}.coverage, 'resources', ${alias}.resources, 'correlations', ${alias}.correlations)`;

export async function finalizeDiscoverySnapshot(
  client: PoolClient, payload: DiscoveryJobPayload, projectId: string, resources: DiscoveredExternalResource[] = [],
) {
  // Callers hold the target row lock, which serializes finalization and discovery enqueue.
  const keys = [payload.organizationId, payload.cloudTargetId, payload.discoveryId];
  const { rows: [run] } = await client.query<{ status: DiscoverySnapshot['inventoryStatus']; completedAt: string }>(`
    SELECT inventory->>'status' AS status, inventory->>'completedAt' AS "completedAt"
    FROM discovery_runs WHERE (organization_id, cloud_target_id, discovery_id) = ($1, $2, $3)
      AND inventory->>'status' IN ('succeeded', 'partial', 'failed', 'skipped')`, keys);
  if (!run) return;
  const usable = run.status === 'succeeded' || run.status === 'partial';
  const correlations = usable ? await readCorrelations(client, payload, run.completedAt) : [];
  await client.query(`
    INSERT INTO discovery_snapshots (organization_id, cloud_target_id, discovery_id, project_id, requested_at,
      started_at, completed_at, inventory_status, coverage, resources, correlations)
    SELECT organization_id, cloud_target_id, discovery_id, $4, requested_at,
      (inventory->>'startedAt')::timestamptz, (inventory->>'completedAt')::timestamptz,
      inventory->>'status', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('resourceType', entry->'resourceType', 'scope', entry->'scope',
          'count', entry->'count', 'status', entry->'status', 'message', NULL))
        FROM jsonb_array_elements(inventory->'coverage') AS entry
      ), '[]'), $5::jsonb, $6::jsonb
    FROM discovery_runs WHERE (organization_id, cloud_target_id, discovery_id) = ($1, $2, $3)
    ON CONFLICT DO NOTHING`, [...keys, projectId,
    JSON.stringify(usable ? resources
      .filter(resource => isManageableResourceType(resource.resourceType))
      .map(resource => normalizeDriftResource(projectId, resource)) : []),
    JSON.stringify(correlations),
  ]);

  const { rows: pairs } = await client.query<{ current: DiscoverySnapshot; previous: DiscoverySnapshot | null }>(`
    WITH finalized AS (
      SELECT discovery_id, requested_at FROM discovery_runs
      WHERE (organization_id, cloud_target_id, discovery_id) = ($1, $2, $3)
    ), candidates AS (
      SELECT * FROM finalized
      UNION ALL
      SELECT successor.* FROM finalized f CROSS JOIN LATERAL (
        SELECT discovery_id, requested_at FROM discovery_runs
        WHERE (organization_id, cloud_target_id) = ($1, $2)
          AND (requested_at, discovery_id) > (f.requested_at, f.discovery_id)
        ORDER BY requested_at, discovery_id LIMIT 1
      ) successor
    )
    SELECT ${snapshotJson('s')} AS current, CASE WHEN p.discovery_id IS NOT NULL THEN ${snapshotJson('p')} END AS previous
    FROM candidates n
    JOIN discovery_snapshots s ON (s.organization_id, s.cloud_target_id, s.discovery_id) = ($1, $2, n.discovery_id)
    LEFT JOIN LATERAL (
      SELECT discovery_id FROM discovery_runs WHERE (organization_id, cloud_target_id) = ($1, $2)
        AND (requested_at, discovery_id) < (n.requested_at, n.discovery_id)
      ORDER BY requested_at DESC, discovery_id DESC LIMIT 1
    ) predecessor ON true
    LEFT JOIN discovery_snapshots p ON (p.organization_id, p.cloud_target_id, p.discovery_id) = ($1, $2, predecessor.discovery_id)
    WHERE (predecessor.discovery_id IS NULL OR p.discovery_id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM discovery_comparisons c
        WHERE (c.organization_id, c.cloud_target_id, c.discovery_id) = ($1, $2, n.discovery_id))`, keys);
  const autoResolved: AutoResolvedItem[] = [];
  const { rows: [stateRow] } = await client.query<{ bucket: string | null }>(`SELECT state_bucket AS bucket FROM cloud_targets
    WHERE (organization_id, id) = ($1, $2) AND state_bucket_source = 'project'`, keys.slice(0, 2));
  const ownStateBucket = stateRow?.bucket ?? null;
  for (const { current, previous } of pairs) {
    const { scopeResults, changes } = compareDiscoverySnapshots(previous, current);
    const currentKeys = [...keys.slice(0, 2), current.discoveryId];
    await client.query(`
      INSERT INTO discovery_comparisons
        (organization_id, cloud_target_id, discovery_id, previous_discovery_id, scope_results, changes)
      VALUES ($1, $2, $3, $4, $5, $6)`, [
      ...currentKeys, previous?.discoveryId ?? null, JSON.stringify(scopeResults), JSON.stringify(changes),
    ]);
    if (!changes.length) continue;
    // A change a finished Soldeck action explains is stored resolved: nobody needs to review it.
    const doneNotes: Record<string, string> = {};
    for (const change of changes) {
      if (isDoneBySoldeck(change)) doneNotes[change.changeKey] = doneBySoldeckNote(change);
      // The state bucket Soldeck created inside this project is Soldeck's own change too (exact recorded name).
      else if (change.kind === 'added' && change.identity.resourceType === 'bucket' && ownStateBucket &&
        change.identity.nativeName === ownStateBucket) doneNotes[change.changeKey] = STATE_BUCKET_CREATED_NOTE;
    }
    const { rows: inserted } = await client.query<{ id: string; changeKey: string; status: string }>(`
      INSERT INTO drift_review_items (organization_id, cloud_target_id, discovery_id, change_key,
        resource_type, scope, region, native_name, kind, classification, observed_at, status, updated_by, resolution_note)
      SELECT $1, $2, $3, change->>'changeKey', change #>> '{identity,resourceType}', change->>'scope',
        change #>> '{identity,region}', change #>> '{identity,nativeName}', change->>'kind', change->>'classification', $5,
        CASE WHEN $6::jsonb->>(change->>'changeKey') IS NULL THEN 'open' ELSE 'resolved' END,
        CASE WHEN $6::jsonb->>(change->>'changeKey') IS NULL THEN 'system' ELSE $7 END,
        $6::jsonb->>(change->>'changeKey')
      FROM jsonb_array_elements($4::jsonb) AS change
      RETURNING id, change_key AS "changeKey", status`,
    [...currentKeys, JSON.stringify(changes), current.completedAt, JSON.stringify(doneNotes), DRIFT_AUTO_RESOLVE_ACTOR]);
    const byKey = new Map(changes.map(change => [change.changeKey, change]));
    for (const row of inserted) {
      const change = byKey.get(row.changeKey);
      if (row.status === 'resolved' && change) {
        autoResolved.push({ ...autoResolvedItem(row.id, current.discoveryId, change, false), note: doneNotes[row.changeKey]! });
      }
    }
  }
  if (usable) {
    autoResolved.push(...await resolveEarlierDoneBySoldeck(client, payload.organizationId, payload.cloudTargetId));
    autoResolved.push(...await resolveEarlierMissedBySoldeck(client, payload.organizationId, payload.cloudTargetId));
  }
  if (autoResolved.length) {
    // One entry per sync, grouped with it in Activity by `discoveryId`.
    await appendDiscoveryAudit(client, payload.organizationId, payload.cloudTargetId, DRIFT_AUTO_RESOLVE_ACTOR,
      'outside_change_auto_resolved', 'resolved', {
        discoveryId: payload.discoveryId,
        projectId,
        count: autoResolved.length,
        items: autoResolved.slice(0, AUDITED_ITEM_LIMIT),
      });
  }
}

const STATE_BUCKET_CREATED_NOTE = 'Done by Soldeck: Soldeck created this bucket to keep its records for this project.';

/** Items listed in one audit entry; `count` always has the full number. */
const AUDITED_ITEM_LIMIT = 50;

interface AutoResolvedItem {
  driftReviewItemId: string;
  discoveryId: string;
  kind: DriftChange['kind'];
  resourceType: DriftResourceIdentity['resourceType'];
  region: string;
  nativeName: string;
  note: string;
  soldeckChanges: Array<Pick<DriftCorrelation, 'kind' | 'id' | 'status'>>;
  /** True when the item was found earlier and left open, before the sync closed such items itself. */
  earlier: boolean;
}

function autoResolvedItem(id: string, discoveryId: string, change: DriftChange, earlier: boolean): AutoResolvedItem {
  const { resourceType, region, nativeName } = change.identity;
  return {
    driftReviewItemId: id, discoveryId, kind: change.kind, resourceType, region, nativeName,
    note: doneBySoldeckNote(change),
    soldeckChanges: change.correlations.map(({ kind, id: correlationId, status }) => ({ kind, id: correlationId, status })),
    earlier,
  };
}

/**
 * Open items stored as "outside Soldeck" because, when they were found, no Soldeck change matched
 * them (before round 15 a removed managed secret was looked up at the default region instead of
 * "global"). Each sync matches them again against Soldeck's finished changes in the same window the
 * original comparison used, and closes the ones Soldeck did itself.
 */
async function resolveEarlierMissedBySoldeck(client: PoolClient, organizationId: string, cloudTargetId: string) {
  const { rows } = await client.query<{
    id: string; discoveryId: string; change: DriftChange; currentCompletedAt: Date; previousStartedAt: Date | null;
  }>(`
    SELECT i.id, i.discovery_id AS "discoveryId", change.value AS change, s.completed_at AS "currentCompletedAt",
      COALESCE(p.started_at, p.completed_at) AS "previousStartedAt"
    FROM drift_review_items i JOIN discovery_comparisons c USING (organization_id, cloud_target_id, discovery_id)
    JOIN discovery_snapshots s ON (s.organization_id, s.cloud_target_id, s.discovery_id) =
      (c.organization_id, c.cloud_target_id, c.discovery_id)
    JOIN discovery_snapshots p ON (p.organization_id, p.cloud_target_id, p.discovery_id) =
      (c.organization_id, c.cloud_target_id, c.previous_discovery_id)
    JOIN LATERAL (
      SELECT value FROM jsonb_array_elements(c.changes) WHERE value->>'changeKey' = i.change_key
    ) change ON true
    WHERE (i.organization_id, i.cloud_target_id) = ($1, $2) AND i.status <> 'resolved'
      AND i.classification = 'out_of_band'
    ORDER BY i.observed_at, i.id
    FOR UPDATE OF i`, [organizationId, cloudTargetId]);
  if (!rows.length) return [];
  const correlationsByDiscovery = new Map<string, DriftCorrelation[]>();
  const done: Array<{ id: string; discoveryId: string; change: DriftChange }> = [];
  for (const row of rows) {
    const currentCompletedAt = row.currentCompletedAt.toISOString();
    let correlations = correlationsByDiscovery.get(row.discoveryId);
    if (!correlations) {
      correlations = await readCorrelations(client,
        { organizationId, cloudTargetId, discoveryId: row.discoveryId } as DiscoveryJobPayload, currentCompletedAt);
      correlationsByDiscovery.set(row.discoveryId, correlations);
    }
    // The same window `compareDiscoverySnapshots` uses: started before this sync finished, and not
    // finished before the previous sync started.
    const key = driftIdentityKey(row.change.identity);
    const matched = correlations.filter(correlation => driftIdentityKey(correlation.resource) === key
      && Date.parse(correlation.startedAt) <= Date.parse(currentCompletedAt)
      && (!correlation.completedAt || !row.previousStartedAt
        || Date.parse(correlation.completedAt) >= row.previousStartedAt.getTime()));
    const change: DriftChange = { ...row.change, correlations: matched, classification: matched.length ? 'soldeck_change_possible' : 'out_of_band' };
    if (isDoneBySoldeck(change)) done.push({ id: row.id, discoveryId: row.discoveryId, change });
  }
  if (!done.length) return [];
  const { rows: updated } = await client.query<{ id: string }>(`
    UPDATE drift_review_items i SET status = 'resolved', classification = 'soldeck_change_possible',
      version = i.version + 1, updated_at = clock_timestamp(), updated_by = $3, resolution_note = u.note
    FROM unnest($4::uuid[], $5::text[]) AS u(id, note)
    WHERE (i.organization_id, i.cloud_target_id) = ($1, $2) AND i.id = u.id AND i.status <> 'resolved'
    RETURNING i.id`,
  [organizationId, cloudTargetId, DRIFT_AUTO_RESOLVE_ACTOR, done.map(row => row.id), done.map(row => doneBySoldeckNote(row.change))]);
  const resolved = new Set(updated.map(row => row.id));
  return done.filter(row => resolved.has(row.id)).map(row => autoResolvedItem(row.id, row.discoveryId, row.change, true));
}

/**
 * Closes items found by an earlier sync that a finished Soldeck change explains but that are still
 * waiting for review (for example items stored before the sync closed them itself). The same rule
 * as for new items, read from the change stored with the item, so it never closes anything else.
 */
async function resolveEarlierDoneBySoldeck(client: PoolClient, organizationId: string, cloudTargetId: string) {
  const { rows } = await client.query<{ id: string; discoveryId: string; change: DriftChange }>(`
    SELECT i.id, i.discovery_id AS "discoveryId", change.value AS change
    FROM drift_review_items i JOIN discovery_comparisons c USING (organization_id, cloud_target_id, discovery_id)
    JOIN LATERAL (
      SELECT value FROM jsonb_array_elements(c.changes) WHERE value->>'changeKey' = i.change_key
    ) change ON true
    WHERE (i.organization_id, i.cloud_target_id) = ($1, $2) AND i.status <> 'resolved'
      AND i.classification = 'soldeck_change_possible'
    ORDER BY i.observed_at, i.id
    FOR UPDATE OF i`, [organizationId, cloudTargetId]);
  const done = rows.filter(row => isDoneBySoldeck(row.change));
  if (!done.length) return [];
  const { rows: updated } = await client.query<{ id: string }>(`
    UPDATE drift_review_items i SET status = 'resolved', version = i.version + 1, updated_at = clock_timestamp(),
      updated_by = $3, resolution_note = u.note
    FROM unnest($4::uuid[], $5::text[]) AS u(id, note)
    WHERE (i.organization_id, i.cloud_target_id) = ($1, $2) AND i.id = u.id AND i.status <> 'resolved'
    RETURNING i.id`,
  [organizationId, cloudTargetId, DRIFT_AUTO_RESOLVE_ACTOR, done.map(row => row.id), done.map(row => doneBySoldeckNote(row.change))]);
  const resolved = new Set(updated.map(row => row.id));
  return done.filter(row => resolved.has(row.id)).map(row => autoResolvedItem(row.id, row.discoveryId, row.change, true));
}
