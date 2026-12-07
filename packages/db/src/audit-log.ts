import type { Pool } from 'pg';
import {
  AuditLogEntryNotFound,
  DEFAULT_AUDIT_LOG_LIMIT,
  isValidAuditEntryId,
  parseAuditLogFilter,
  sanitizeAuditDetails,
  type AuditLogEntry,
  type AuditLogFilter,
  type AuditLogFilterOptions,
  type AuditLogPage,
} from '../../core/src/audit-log';

/** Pages an Activity row can link to, collected for one page of events. */
export interface AuditLinkTargets {
  cloudTargetIds: readonly string[];
  environmentIds: readonly string[];
  deploymentIds: readonly string[];
  operationIds: readonly string[];
  resources: ReadonlyArray<{ kind: string; origin: 'managed' | 'external'; id: string }>;
}

/**
 * The link targets that no longer have a page. A project is `disconnected` when it was
 * disconnected and owns no Environment any more (its page 404s); a connected project, or a
 * disconnected one that still owns Environments, stays reachable read-only. Resources are keyed
 * `kind:origin:id`.
 */
export interface MissingAuditLinkTargets {
  projects: Record<string, 'removed' | 'disconnected'>;
  environments: string[];
  deployments: string[];
  operations: string[];
  resources: string[];
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uniqueIds = (values: readonly string[]) => [...new Set(values.filter(value => UUID_PATTERN.test(value)))];

interface AuditLogRow {
  id: string;
  organizationId: string;
  applicationId: string | null;
  applicationName: string | null;
  environmentId: string | null;
  environmentName: string | null;
  cloudTargetId: string | null;
  cloudTargetName: string | null;
  cloudTargetProjectId: string | null;
  actor: string;
  action: string;
  outcome: string;
  details: unknown;
  occurredAt: Date | string;
}

const SELECT_AUDIT_ENTRY = `
  SELECT
    al.id::text AS id,
    al.organization_id AS "organizationId",
    al.application_id AS "applicationId",
    a.name AS "applicationName",
    al.environment_id AS "environmentId",
    e.name AS "environmentName",
    al.cloud_target_id AS "cloudTargetId",
    ct.display_name AS "cloudTargetName",
    ct.project_id AS "cloudTargetProjectId",
    al.actor,
    al.action,
    al.outcome,
    al.details,
    al.occurred_at AS "occurredAt"
  FROM audit_log al
  LEFT JOIN applications a
    ON a.organization_id = al.organization_id AND a.id = al.application_id
  LEFT JOIN environments e
    ON e.organization_id = al.organization_id AND e.id = al.environment_id
  LEFT JOIN cloud_targets ct
    ON ct.organization_id = al.organization_id AND ct.id = al.cloud_target_id
`;

function toAuditLogEntry(row: AuditLogRow): AuditLogEntry {
  return {
    id: String(row.id),
    organizationId: row.organizationId,
    applicationId: row.applicationId,
    applicationName: row.applicationName,
    environmentId: row.environmentId,
    environmentName: row.environmentName,
    cloudTargetId: row.cloudTargetId,
    cloudTargetName: row.cloudTargetName,
    cloudTargetProjectId: row.cloudTargetProjectId,
    actor: row.actor,
    action: row.action,
    outcome: row.outcome,
    details: sanitizeAuditDetails(row.details),
    occurredAt: row.occurredAt instanceof Date ? row.occurredAt.toISOString() : new Date(row.occurredAt).toISOString(),
  };
}

/**
 * `hiddenCloudTargetIds`: projects the signed-in account cannot reach (project-reach.ts). Their
 * entries are left out everywhere: entries of the project, of its Environments, of a grouping
 * that has Environments only in such projects, and entries whose details name the project's id.
 */
export function auditLogExplorer(pool: Pool, organizationId: string, hiddenCloudTargetIds: readonly string[] = []) {
  const hidden = [...hiddenCloudTargetIds];
  /** `$n` is the hidden Cloud Target ids. True for an entry the account may see. */
  const visibleEntry = (n: number) => hidden.length === 0 ? 'TRUE' : `(
    (al.cloud_target_id IS NULL OR NOT (al.cloud_target_id = ANY($${n}::uuid[])))
    AND NOT EXISTS (SELECT 1 FROM environments he WHERE he.organization_id = al.organization_id
      AND he.id = al.environment_id AND he.cloud_target_id = ANY($${n}::uuid[]))
    AND NOT (al.application_id IS NOT NULL AND al.cloud_target_id IS NULL AND al.environment_id IS NULL
      AND EXISTS (SELECT 1 FROM environments he WHERE he.organization_id = al.organization_id AND he.application_id = al.application_id)
      AND NOT EXISTS (SELECT 1 FROM environments he WHERE he.organization_id = al.organization_id
        AND he.application_id = al.application_id AND NOT (he.cloud_target_id = ANY($${n}::uuid[]))))
    AND NOT EXISTS (SELECT 1 FROM cloud_targets hp WHERE hp.organization_id = al.organization_id
      AND hp.id = ANY($${n}::uuid[]) AND position(hp.project_id in al.details::text) > 0))`;
  return {
    async query(rawFilter: AuditLogFilter | Record<string, unknown> | URLSearchParams = {}): Promise<AuditLogPage> {
      const filter = parseAuditLogFilter(rawFilter);
      const limit = filter.limit ?? DEFAULT_AUDIT_LOG_LIMIT;

      const conditions: string[] = ['al.organization_id = $1'];
      const values: unknown[] = [organizationId];
      if (hidden.length) {
        values.push(hidden);
        conditions.push(visibleEntry(values.length));
      }

      if (filter.applicationId) {
        values.push(filter.applicationId);
        conditions.push(`al.application_id = $${values.length}`);
      }
      if (filter.environmentId) {
        values.push(filter.environmentId);
        conditions.push(`al.environment_id = $${values.length}`);
      }
      if (filter.cloudTargetId) {
        // A project that was disconnected and connected again has one cloud target per connection;
        // its history spans all of them, so the filter matches every target with the same GCP project ID.
        values.push(filter.cloudTargetId);
        conditions.push(`al.cloud_target_id IN (
          SELECT same.id FROM cloud_targets chosen
          JOIN cloud_targets same ON same.organization_id = chosen.organization_id AND same.project_id = chosen.project_id
          WHERE chosen.organization_id = $1 AND chosen.id = $${values.length})`);
      }
      if (filter.action) {
        values.push(filter.action);
        conditions.push(`al.action = $${values.length}`);
      }
      if (filter.outcome) {
        values.push(filter.outcome);
        conditions.push(`al.outcome = $${values.length}`);
      }
      if (filter.from) {
        values.push(filter.from);
        conditions.push(`al.occurred_at >= $${values.length}::timestamptz`);
      }
      if (filter.to) {
        values.push(filter.to);
        conditions.push(`al.occurred_at <= $${values.length}::timestamptz`);
      }
      if (filter.actions) {
        values.push(filter.actions);
        conditions.push(`al.action = ANY($${values.length}::text[])`);
      }
      if (filter.excludeActions && filter.excludeActions.length > 0) {
        values.push(filter.excludeActions);
        conditions.push(`NOT (al.action = ANY($${values.length}::text[]))`);
      }
      if (filter.detailRefs) {
        const refs: string[] = [];
        for (const ref of filter.detailRefs) {
          if (ref.values.length === 0) continue;
          values.push(ref.key);
          const keyParam = values.length;
          values.push(ref.values);
          refs.push(`al.details->>($${keyParam}::text) = ANY($${values.length}::text[])`);
        }
        conditions.push(refs.length > 0 ? `(${refs.join(' OR ')})` : 'FALSE');
      }
      if (filter.cursor) {
        values.push(filter.cursor);
        conditions.push(`al.id < $${values.length}::bigint`);
      }

      values.push(limit + 1);
      const sql = `${SELECT_AUDIT_ENTRY}
        WHERE ${conditions.join(' AND ')}
        ORDER BY al.id DESC
        LIMIT $${values.length}`;

      const { rows } = await pool.query<AuditLogRow>(sql, values);
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const entries = pageRows.map(toAuditLogEntry);
      const nextCursor = hasMore && entries.length > 0 ? entries[entries.length - 1].id : null;

      return { entries, nextCursor };
    },

    async getAuditEntry(id: string): Promise<AuditLogEntry> {
      if (!isValidAuditEntryId(id)) {
        throw new AuditLogEntryNotFound('Audit Log entry not found.');
      }
      const { rows: [row] } = await pool.query<AuditLogRow>(
        `${SELECT_AUDIT_ENTRY}
         WHERE al.organization_id = $1 AND al.id = $2::bigint AND ${visibleEntry(3)}`,
        hidden.length ? [organizationId, id, hidden] : [organizationId, id],
      );
      if (!row) {
        throw new AuditLogEntryNotFound('Audit Log entry not found.');
      }
      return toAuditLogEntry(row);
    },

    /**
     * Which of the given link targets no longer exist, in one query for a whole page of
     * Activity events. Mirrors the 404 rules of the pages the links open.
     */
    async findMissingLinkTargets(targets: AuditLinkTargets): Promise<MissingAuditLinkTargets> {
      const projects = uniqueIds(targets.cloudTargetIds);
      const environments = uniqueIds(targets.environmentIds);
      const deployments = uniqueIds(targets.deploymentIds);
      const operations = uniqueIds(targets.operationIds);
      const managed = uniqueIds(targets.resources.filter(item => item.origin === 'managed').map(item => item.id));
      const external = uniqueIds(targets.resources.filter(item => item.origin === 'external').map(item => item.id));
      const found = new Map<string, string>();
      if (projects.length + environments.length + deployments.length + operations.length + managed.length + external.length > 0) {
        const { rows } = await pool.query<{ kind: string; key: string; state: string }>(
          `SELECT 'project' AS kind, ct.id::text AS key,
             CASE WHEN ct.disconnected_at IS NULL OR EXISTS (
               SELECT 1 FROM environments e WHERE e.organization_id = ct.organization_id AND e.cloud_target_id = ct.id
             ) THEN 'ok' ELSE 'disconnected' END AS state
           FROM cloud_targets ct WHERE ct.organization_id = $1 AND ct.id = ANY($2::uuid[])
           UNION ALL
           SELECT 'environment', e.id::text, 'ok' FROM environments e
           WHERE e.organization_id = $1 AND e.id = ANY($3::uuid[])
           UNION ALL
           SELECT 'deployment', d.id::text, 'ok' FROM deployments d
           WHERE d.organization_id = $1 AND d.id = ANY($4::uuid[])
           UNION ALL
           SELECT 'operation', o.id::text, 'ok' FROM operations o
           WHERE o.organization_id = $1 AND o.id = ANY($5::uuid[])
           UNION ALL
           SELECT 'resource', kinds.kind || ':managed:' || mr.id::text, 'ok' FROM managed_resources mr
           JOIN environments e ON e.organization_id = mr.organization_id AND e.id = mr.environment_id
           CROSS JOIN LATERAL (VALUES (mr.resource_type), ('*')) AS kinds(kind)
           WHERE mr.organization_id = $1 AND mr.id = ANY($6::uuid[]) AND mr.released_at IS NULL
             -- A removed Job, Database, Secret or Bucket keeps its row (healthy, nothing applied) but its
             -- page 404s, as it is no longer listed. The Service page still opens such a row.
             AND (mr.resource_type = 'service' OR mr.status <> 'healthy' OR mr.applied_spec IS NOT NULL)
           UNION ALL
           SELECT 'resource', er.resource_type || ':external:' || er.id::text, 'ok' FROM external_resources er
           JOIN cloud_targets ct ON ct.organization_id = er.organization_id AND ct.id = er.cloud_target_id
           WHERE er.organization_id = $1 AND er.id = ANY($7::uuid[])`,
          [organizationId, projects, environments, deployments, operations, managed, external],
        );
        for (const row of rows) found.set(`${row.kind}:${row.key.toLowerCase()}`, row.state);
      }
      const missing = (kind: string, values: readonly string[]) =>
        [...new Set(values)].filter(value => !found.has(`${kind}:${value.toLowerCase()}`));
      const projectStates: MissingAuditLinkTargets['projects'] = {};
      for (const id of new Set(targets.cloudTargetIds)) {
        const state = found.get(`project:${id.toLowerCase()}`);
        if (!state) projectStates[id] = 'removed';
        else if (state === 'disconnected') projectStates[id] = 'disconnected';
      }
      return {
        projects: projectStates,
        environments: missing('environment', targets.environmentIds),
        deployments: missing('deployment', targets.deploymentIds),
        operations: missing('operation', targets.operationIds),
        resources: missing('resource', targets.resources.map(item => `${item.kind}:${item.origin}:${item.id}`)),
      };
    },

    async listFilterOptions(): Promise<AuditLogFilterOptions> {
      const [actionsRes, outcomesRes, appsRes, envsRes, targetsRes] = await Promise.all([
        pool.query<{ action: string }>(
          'SELECT DISTINCT action FROM audit_log WHERE organization_id = $1 ORDER BY action ASC',
          [organizationId],
        ),
        pool.query<{ outcome: string }>(
          'SELECT DISTINCT outcome FROM audit_log WHERE organization_id = $1 ORDER BY outcome ASC',
          [organizationId],
        ),
        pool.query<{ id: string; name: string }>(
          `SELECT a.id, a.name FROM applications a WHERE a.organization_id = $1
             AND (EXISTS (SELECT 1 FROM environments e WHERE e.organization_id = a.organization_id
                    AND e.application_id = a.id AND NOT (e.cloud_target_id = ANY($2::uuid[])))
               OR NOT (EXISTS (SELECT 1 FROM environments e WHERE e.organization_id = a.organization_id AND e.application_id = a.id)
                 OR a.name IN (SELECT h.project_id FROM cloud_targets h WHERE h.id = ANY($2::uuid[]))))
           ORDER BY a.name ASC, a.id ASC`,
          [organizationId, hidden],
        ),
        pool.query<{
          id: string;
          applicationId: string;
          name: string;
          cloudTargetId: string | null;
          projectId: string | null;
          projectName: string | null;
        }>(
          `SELECT
             e.id,
             e.application_id AS "applicationId",
             e.name,
             e.cloud_target_id AS "cloudTargetId",
             ct.project_id AS "projectId",
             ct.display_name AS "projectName"
           FROM environments e
           LEFT JOIN cloud_targets ct
             ON ct.organization_id = e.organization_id AND ct.id = e.cloud_target_id
           WHERE e.organization_id = $1 AND NOT (e.cloud_target_id = ANY($2::uuid[]))
           ORDER BY COALESCE(ct.display_name, ct.project_id, '') ASC, e.name ASC, e.id ASC`,
          [organizationId, hidden],
        ),
        pool.query<{ id: string; displayName: string; projectId: string }>(
          `SELECT id, display_name AS "displayName", project_id AS "projectId", disconnected_at AS "disconnectedAt"
           FROM cloud_targets WHERE organization_id = $1 AND NOT (id = ANY($2::uuid[]))
           ORDER BY project_id ASC, disconnected_at DESC NULLS FIRST, id ASC`,
          [organizationId, hidden],
        ),
      ]);

      return {
        actions: actionsRes.rows.map(row => row.action),
        outcomes: outcomesRes.rows.map(row => row.outcome),
        applications: appsRes.rows,
        environments: envsRes.rows,
        cloudTargets: targetsRes.rows,
      };
    },
  };
}
