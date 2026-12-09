import type { Pool, PoolClient } from 'pg';
import { CloudTargetNotFound } from '@soldeck/core';
import { gcpConsoleUrl } from '../../core/src/external-resources';
import type { ActorContext } from '../../core/src/actor';
import {
  isAutoResolvedBySoldeck, isDoneBySoldeck,
  type DiscoveryComparison, type DiscoverySchedule, type DriftChange, type DriftReviewItem, type DriftReviewPage,
  type DriftReviewStatus, type DriftReviewTransitionRequest, type UpdateDiscoveryScheduleRequest,
} from '../../core/src/drift-review';
import { driftIdentityKey, readManagedDriftIdentities } from './discovery-snapshots';
import { appendDiscoveryAudit } from './discovery-audit';
import { discoveryTransaction, requestedDiscoveryTransaction } from './external-resources';
import { refuseHidden } from './project-reach';

export class DriftReviewConflict extends Error {}
export class DriftReviewItemNotFound extends Error {}

export interface DriftReviewListOptions {
  status?: DriftReviewStatus;
  limit: number;
  cursor?: { observedAt: string; id: string };
}

const scheduleColumns = `cloud_target_id AS "cloudTargetId", enabled, interval_minutes AS "intervalMinutes",
  next_run_at AS "nextRunAt", last_enqueued_at AS "lastEnqueuedAt", last_discovery_id AS "lastDiscoveryId",
  updated_at AS "updatedAt", CASE WHEN enabled THEN NULL ELSE updated_at END AS "pausedAt",
  CASE WHEN enabled THEN NULL ELSE updated_by END AS "pausedBy"`;

const itemSelect = `
  SELECT i.id, i.cloud_target_id AS "cloudTargetId", i.discovery_id AS "discoveryId",
    i.observed_at AS "observedAt", to_char(i.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorTime",
    i.status, i.version, i.updated_at AS "updatedAt", i.updated_by AS "updatedBy", i.resolution_note AS "resolutionNote",
    i.classification AS "itemClassification", change.value AS change
  FROM drift_review_items i JOIN discovery_comparisons c USING (organization_id, cloud_target_id, discovery_id)
  JOIN LATERAL (
    SELECT value FROM jsonb_array_elements(c.changes) WHERE value->>'changeKey' = i.change_key
  ) change ON true`;

type ItemRow = Omit<DriftReviewItem, keyof DriftChange | 'links' | 'observedAt' | 'updatedAt'> & {
  observedAt: Date; updatedAt: Date; cursorTime: string; change: DriftChange;
  /** The item's own classification: a later sync can find that Soldeck made a change first stored as outside. */
  itemClassification: DriftChange['classification'];
};

function trimSchedule(schedule: DiscoverySchedule): DiscoverySchedule {
  return {
    ...schedule,
    nextRunAt: schedule.nextRunAt && new Date(schedule.nextRunAt).toISOString(),
    lastEnqueuedAt: schedule.lastEnqueuedAt && new Date(schedule.lastEnqueuedAt).toISOString(),
    updatedAt: new Date(schedule.updatedAt).toISOString(),
    // The scheduler only writes enabled rows, so a paused row's last change is the pause (or a later interval edit).
    pausedAt: schedule.enabled || !schedule.pausedAt ? null : new Date(schedule.pausedAt).toISOString(),
    pausedBy: schedule.enabled ? null : schedule.pausedBy ?? null,
  };
}

const WORKSPACE_RESOURCE_KINDS = new Set(['service', 'job', 'database', 'bucket', 'secret']);
const RESOURCE_DETAIL_SEGMENTS: Record<string, string> = {
  service: 'services',
  job: 'jobs',
  database: 'databases',
  bucket: 'buckets',
  secret: 'secrets',
};

export function driftReview(pool: Pool, { organizationId, actor, hiddenCloudTargetIds }: ActorContext) {
  /** Keeps a running change the account cannot see out of the `waiting_for_change` answer. */
  const hidden = hiddenCloudTargetIds ?? [];
  /** A row of a project the account cannot reach ends exactly like an id that names nothing (docs/adr/0006). */
  const reader = { organizationId, hiddenCloudTargetIds: hidden };
  const projectMissing = () => new CloudTargetNotFound('Project not found.');
  const itemMissing = () => new DriftReviewItemNotFound('Drift review item not found.');
  async function linksForRows(db: Pool | PoolClient, cloudTargetId: string, rows: ItemRow[]): Promise<DriftReviewItem[]> {
    if (!rows.length) return [];
    const managed = await readManagedDriftIdentities(db, organizationId, cloudTargetId);
    const { rows: resources } = await db.query<DriftChange['identity'] & { id: string }>(`
      SELECT er.id, ct.project_id AS "projectId", er.resource_type AS "resourceType", er.region, er.native_name AS "nativeName"
      FROM external_resources er JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
      WHERE (er.organization_id, er.cloud_target_id) = ($1, $2) AND ct.disconnected_at IS NULL`,
    [organizationId, cloudTargetId]);
    const externalByKey = new Map(resources.map(resource => [driftIdentityKey(resource), resource.id]));
    // Managed records Soldeck still has applied in GCP. A record whose removal was applied is gone.
    const managedIds = [...new Set(managed.map(resource => resource.id))];
    const { rows: applied } = managedIds.length ? await db.query<{ id: string }>(`
      SELECT id FROM managed_resources
      WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND applied_spec IS NOT NULL`,
    [organizationId, managedIds]) : { rows: [] };
    const appliedManaged = new Set(applied.map(row => row.id));
    return rows.map(({ change, observedAt, updatedAt, cursorTime: _cursorTime, itemClassification, ...row }) => {
      const { projectId, resourceType, region, nativeName } = change.identity;
      const key = driftIdentityKey(change.identity);
      const managedMatches = managed.filter(resource => resource.connected && !resource.released && driftIdentityKey(resource) === key);
      const managedMatch = managedMatches.length === 1 ? managedMatches[0] : undefined;
      const externalId = externalByKey.get(key);
      // Closed by the sync because Soldeck made it, now or on a later sync that matched it again.
      const doneBySoldeck = isDoneBySoldeck(change) || isAutoResolvedBySoldeck(row);
      // A removed resource that Soldeck no longer has and GCP no longer lists has nothing to open.
      const gone = change.kind === 'removed' && !externalId && (!managedMatch || !appliedManaged.has(managedMatch.id));
      const resourceQuery = WORKSPACE_RESOURCE_KINDS.has(resourceType)
        ? `?tab=resources&kind=${encodeURIComponent(resourceType)}`
        : '?tab=resources';
      const envHref = managedMatch
        ? `/projects/${encodeURIComponent(cloudTargetId)}/environments/${encodeURIComponent(managedMatch.environmentId)}${resourceQuery}`
        : null;
      const detailSegment = RESOURCE_DETAIL_SEGMENTS[resourceType];
      const inspectHref = gone ? null : managedMatch
        ? detailSegment ? `/${detailSegment}/managed/${encodeURIComponent(managedMatch.id)}` : envHref
        : externalId && detailSegment ? `/${detailSegment}/external/${encodeURIComponent(externalId)}` : null;
      // Nothing to fix when Soldeck made the change itself or the resource is gone for good.
      const remediationHref = managedMatch && !managedMatch.adopted && !externalId && !doneBySoldeck && !gone
        ? envHref : null;
      return {
        ...change, classification: itemClassification ?? change.classification, ...row,
        observedAt: observedAt.toISOString(), updatedAt: updatedAt.toISOString(),
        ...(doneBySoldeck ? { doneBySoldeck: true } : {}),
        links: { consoleUrl: gcpConsoleUrl(projectId, region, resourceType, nativeName), inspectHref, remediationHref },
      };
    });
  }

  return {
    async readSchedule(cloudTargetId: string): Promise<DiscoverySchedule> {
      await refuseHidden(pool, reader, cloudTargetId, projectMissing);
      const { rows: [schedule] } = await pool.query<DiscoverySchedule>(`
        SELECT t.id AS "cloudTargetId", COALESCE(s.enabled, false) AS enabled,
          COALESCE(s.interval_minutes, 1440) AS "intervalMinutes", s.next_run_at AS "nextRunAt",
          s.last_enqueued_at AS "lastEnqueuedAt", s.last_discovery_id AS "lastDiscoveryId",
          COALESCE(s.updated_at, t.disconnected_at, 'epoch'::timestamptz) AS "updatedAt",
          CASE WHEN COALESCE(s.enabled, false) THEN NULL ELSE s.updated_at END AS "pausedAt",
          CASE WHEN COALESCE(s.enabled, false) THEN NULL ELSE s.updated_by END AS "pausedBy"
        FROM cloud_targets t LEFT JOIN target_discovery_schedules s ON (s.organization_id, s.cloud_target_id) = (t.organization_id, t.id)
        WHERE (t.organization_id, t.id) = ($1, $2)`, [organizationId, cloudTargetId]);
      if (!schedule) throw projectMissing();
      return trimSchedule(schedule);
    },

    async updateSchedule(cloudTargetId: string, input: UpdateDiscoveryScheduleRequest): Promise<DiscoverySchedule> {
      await refuseHidden(pool, reader, cloudTargetId, projectMissing);
      return requestedDiscoveryTransaction(pool, { organizationId, cloudTargetId, hiddenCloudTargetIds: hidden }, async client => {
        const keys = [organizationId, cloudTargetId];
        const { rows: [target] } = await client.query<{ disconnected_at: Date | null }>(`
          SELECT disconnected_at FROM cloud_targets WHERE (organization_id, id) = ($1, $2) FOR UPDATE`, keys);
        if (!target) throw projectMissing();
        if (target.disconnected_at) throw new DriftReviewConflict('Project is disconnected.');
        await client.query(`INSERT INTO target_discovery_schedules (organization_id, cloud_target_id)
          VALUES ($1, $2) ON CONFLICT DO NOTHING`, keys);
        const { rows: [schedule] } = await client.query<DiscoverySchedule>(`
          UPDATE target_discovery_schedules SET enabled = COALESCE($3, enabled), interval_minutes = COALESCE($4, interval_minutes),
            next_run_at = CASE WHEN NOT COALESCE($3, enabled) THEN NULL
              WHEN NOT enabled OR ($4 IS NOT NULL AND $4 <> interval_minutes)
                THEN clock_timestamp() + make_interval(mins => COALESCE($4, interval_minutes))
              ELSE next_run_at END, updated_at = clock_timestamp(), updated_by = $5
          WHERE (organization_id, cloud_target_id) = ($1, $2) RETURNING ${scheduleColumns}`,
        [...keys, input.enabled ?? null, input.intervalMinutes ?? null, actor]);
        return trimSchedule(schedule);
      });
    },

    async listItems(cloudTargetId: string, { status, limit, cursor }: DriftReviewListOptions): Promise<DriftReviewPage> {
      await refuseHidden(pool, reader, cloudTargetId, projectMissing);
      const target = await pool.query('SELECT 1 FROM cloud_targets WHERE (organization_id, id) = ($1, $2)',
        [organizationId, cloudTargetId]);
      if (!target.rowCount) throw projectMissing();
      const [{ rows }, { rows: [latest] }] = await Promise.all([
        pool.query<ItemRow>(`${itemSelect}
          WHERE (i.organization_id, i.cloud_target_id) = ($1, $2) AND ($3::text IS NULL OR i.status = $3)
            AND ($4::timestamptz IS NULL OR (i.observed_at, i.id) < ($4::timestamptz, $5::uuid))
          ORDER BY i.observed_at DESC, i.id DESC LIMIT $6`,
        [organizationId, cloudTargetId, status ?? null, cursor?.observedAt ?? null, cursor?.id ?? null, limit + 1]),
        pool.query<{
          cloudTargetId: string;
          discoveryId: string;
          previousDiscoveryId: string | null;
          createdAt: Date | string;
          scopeResults: DiscoveryComparison['scopeResults'];
          changes: DiscoveryComparison['changes'];
        }>(`SELECT cloud_target_id AS "cloudTargetId", discovery_id AS "discoveryId",
              previous_discovery_id AS "previousDiscoveryId", created_at AS "createdAt",
              scope_results AS "scopeResults", changes
            FROM discovery_comparisons
            WHERE (organization_id, cloud_target_id) = ($1, $2)
            ORDER BY created_at DESC, discovery_id DESC LIMIT 1`,
        [organizationId, cloudTargetId]),
      ]);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const nextCursor = rows.length > limit && last
        ? Buffer.from(JSON.stringify([last.cursorTime, last.id])).toString('base64url') : null;
      const latestComparison: DiscoveryComparison | null = latest
        ? { ...latest, createdAt: latest.createdAt instanceof Date ? latest.createdAt.toISOString() : latest.createdAt }
        : null;
      return { items: await linksForRows(pool, cloudTargetId, page), nextCursor, latestComparison };
    },

    async transitionItem(id: string, status: Exclude<DriftReviewStatus, 'open'>,
      { expectedVersion, note }: DriftReviewTransitionRequest): Promise<DriftReviewItem> {
      await refuseHidden(pool, reader, id, itemMissing);
      // Only to name the project when the request has to wait for a running change.
      const { rows: [owner] } = await pool.query<{ cloudTargetId: string }>(`SELECT cloud_target_id AS "cloudTargetId"
        FROM drift_review_items WHERE (organization_id, id) = ($1, $2)`, [organizationId, id]).catch(() => ({ rows: [] }));
      return requestedDiscoveryTransaction(pool, { organizationId, cloudTargetId: owner?.cloudTargetId, hiddenCloudTargetIds: hidden }, async client => {
        const keys = [organizationId, id];
        const { rows: [target] } = await client.query<{ disconnected_at: Date | null }>(`
          SELECT t.disconnected_at FROM cloud_targets t JOIN drift_review_items i
            ON (t.organization_id, t.id) = (i.organization_id, i.cloud_target_id)
          WHERE (i.organization_id, i.id) = ($1, $2) FOR UPDATE OF t`, keys);
        if (!target) throw itemMissing();
        if (target.disconnected_at) throw new DriftReviewConflict('Project is disconnected.');
        const read = async () => (await client.query<ItemRow>(`${itemSelect}
          WHERE (i.organization_id, i.id) = ($1, $2) FOR UPDATE OF i`, keys)).rows[0];
        let item = await read();
        const retry = item.status === status && item.version - 1 === expectedVersion;
        if (!retry && item.version !== expectedVersion) throw new DriftReviewConflict('Drift review item version has changed.');
        if (item.status !== status) {
          if (item.status === 'resolved' || (item.status === 'investigating' && status === 'acknowledged')) {
            throw new DriftReviewConflict('Invalid drift review transition.');
          }
          await client.query(`
            UPDATE drift_review_items SET status = $3, version = version + 1,
              updated_at = clock_timestamp(), updated_by = $4, resolution_note = $5
            WHERE (organization_id, id) = ($1, $2)`, [...keys, status, actor, status === 'resolved' ? note?.trim() : null]);
          item = await read();
          if (status === 'resolved') {
            const { resourceType, region, nativeName } = item.change.identity;
            await appendDiscoveryAudit(client, organizationId, item.cloudTargetId, actor, 'outside_change_resolved', 'resolved', {
              // Not `discoveryId`: Activity would fold a person's review into that old sync.
              driftReviewItemId: item.id, observedInDiscoveryId: item.discoveryId, kind: item.change.kind,
              resourceType, region, nativeName, note: item.resolutionNote,
            });
          }
        }
        return (await linksForRows(client, item.cloudTargetId, [item]))[0];
      });
    },
  };
}
