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
import { NOT_FOUND_MESSAGE } from '../../core/src/actor';
import { deletionPlanCloudTargetsSql, visibleApplicationSql } from './project-reach';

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

/**
 * `applicationName`: the grouping's current name, SQL over the joined row `a`. An account that
 * cannot see the grouping any more gets no name, exactly as for a grouping that was deleted.
 */
const selectAuditEntry = (applicationName: string) => `
  SELECT
    al.id::text AS id,
    al.organization_id AS "organizationId",
    al.application_id AS "applicationId",
    ${applicationName} AS "applicationName",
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

/**
 * SQL that is true when `text` names the project id `projectId` as a whole word: not as part of a
 * longer id such as `<id>-prod`. The same reading as `mentionsProjectId` in the request guard
 * (letters, digits, `_` and `-` continue a word; case is ignored).
 */
export function mentionsProjectIdSql(text: string, projectId: string): string {
  return `(position(lower(${projectId}) in lower(${text})) > 0 AND lower(${text}) ~ (
    '(^|[^a-z0-9_-])' || regexp_replace(lower(${projectId}), '([^a-z0-9_-])', '\\\\\\1', 'g') || '($|[^a-z0-9_-])'))`;
}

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
 * The install answers and the take-over: each is about the Environments of projects, and is
 * written once per project (`cloud_target_id`), with `details.installEvent` naming the click.
 */
const PROJECT_BOUND_INSTALL_ACTIONS = ['install_copy_confirmed', 'install_copy_answer_cleared', 'install_take_over'] as const;

/** "Create project" (project-creation.ts). Kept here as text: this file does not load the creation code. */
const PROJECT_CREATED_ACTION = 'project_created';

/**
 * `hiddenCloudTargetIds`: projects the signed-in account cannot reach (project-reach.ts). Their
 * entries are left out everywhere: entries of the project, of its Environments, of a grouping
 * tied only to hidden projects, of deletion runs whose plan touches a hidden project, and entries
 * whose details name a hidden project's id (as a whole word, as the request guard reads it).
 *
 * A grouping is tied only to hidden projects when every Environment it has now is in one. One that
 * has no Environment (deleted, or empty) is judged by what is known about it: other audit entries,
 * deletion plans, or its name matching a stored project id. A grouping the account deleted its part
 * of, which lives on for a project it cannot see, reads like a deleted one: its entries stay up to
 * the last one that ties it to a project the account reaches (the end of that deletion), later
 * ones are left out, and none carries its current name.
 *
 * `viewer`: the signed-in Google account. A "Create project" entry follows the creation it is
 * about: one with no project (refused, failed, cancelled, unknown, or created but not added) is
 * shown only to the account that asked; one with its project is shown to the accounts that reach
 * that project, and to any account other than the one that asked without the billing account ID.
 * Left out (internal callers): every entry, as stored.
 */
export function auditLogExplorer(pool: Pool, organizationId: string, hiddenCloudTargetIds: readonly string[] = [],
  viewer?: string | null) {
  const hidden = [...hiddenCloudTargetIds];
  const viewerAccount = viewer === undefined ? undefined : (viewer ?? '').trim().toLowerCase();
  /** The parameters `visibleEntry(first)` reads, from `$first` on: the hidden ids (when any), then the viewer (when given). */
  const visibilityValues = (): unknown[] => [...(hidden.length ? [hidden] : []), ...(viewerAccount !== undefined ? [viewerAccount] : [])];
  const hiddenAt = (first: number) => (hidden.length ? first : null);
  const viewerAt = (first: number) => (viewerAccount === undefined ? null : first + (hidden.length ? 1 : 0));
  /** `$n`: the viewer. A "Create project" entry with no project is the asking account's only. */
  const creationEntryRule = (n: number) =>
    `NOT (al.action = '${PROJECT_CREATED_ACTION}' AND al.cloud_target_id IS NULL AND lower(al.actor) <> $${n}::text)`;
  const SELECT_AUDIT_ENTRY = selectAuditEntry('a.name');
  /** `$n` is the hidden Cloud Target ids. */
  const selectVisibleEntry = (n: number) => hidden.length === 0 ? SELECT_AUDIT_ENTRY
    : selectAuditEntry(`CASE WHEN ${visibleApplicationSql('a', `$${n}`)} THEN a.name END`);
  /**
   * Computes the deletion runs whose plan names a hidden project and the Applications tied only to
   * hidden projects once per query, rather than once per audit_log row. `visible_until` is the id
   * of the last entry that ties a grouping to a project the account reaches; NULL when nothing
   * does. `$n` is the hidden Cloud Target ids (`uuid[]`).
   */
  const visibilityCte = (n: number) => hidden.length === 0 ? '' : `WITH
    hidden_deletions AS MATERIALIZED (
      SELECT DISTINCT ad.id::text AS deletion_id
      FROM application_deletions ad
      CROSS JOIN LATERAL (${deletionPlanCloudTargetsSql('ad')}) dp
      WHERE ad.organization_id = $1 AND dp.cloud_target_id = ANY($${n}::uuid[])
    ),
    hidden_apps AS MATERIALIZED (
      SELECT a.id AS application_id, (
        SELECT max(al2.id) FROM audit_log al2
        WHERE al2.organization_id = a.organization_id AND al2.application_id = a.id
          AND ((al2.cloud_target_id IS NOT NULL AND NOT (al2.cloud_target_id = ANY($${n}::uuid[])))
            OR (al2.details ? 'deletionId'
              AND NOT ((al2.details->>'deletionId') IN (SELECT deletion_id FROM hidden_deletions))))
      ) AS visible_until
      FROM applications a
      WHERE a.organization_id = $1
        AND EXISTS (SELECT 1 FROM environments e
          WHERE e.organization_id = a.organization_id AND e.application_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM environments e
          WHERE e.organization_id = a.organization_id AND e.application_id = a.id
            AND NOT (e.cloud_target_id = ANY($${n}::uuid[])))
      UNION ALL
      SELECT application_id, NULL::bigint AS visible_until FROM (
        SELECT a.id AS application_id, ct.id AS cloud_target_id
        FROM applications a
        JOIN cloud_targets ct ON ct.organization_id = a.organization_id AND ct.project_id = a.name
        WHERE a.organization_id = $1
        UNION ALL
        SELECT al2.application_id, al2.cloud_target_id
        FROM audit_log al2
        WHERE al2.organization_id = $1 AND al2.application_id IS NOT NULL AND al2.cloud_target_id IS NOT NULL
        UNION ALL
        SELECT ad.application_id, dp.cloud_target_id
        FROM application_deletions ad
        CROSS JOIN LATERAL (${deletionPlanCloudTargetsSql('ad')}) dp
        WHERE ad.organization_id = $1
      ) app_targets
      WHERE NOT EXISTS (SELECT 1 FROM environments e
        WHERE e.organization_id = $1 AND e.application_id = app_targets.application_id)
      GROUP BY application_id
      HAVING bool_and(cloud_target_id = ANY($${n}::uuid[]))
    )`;
  /**
   * `$n` is the hidden Cloud Target ids. True for an entry the account may see.
   *
   * An install answer or take-over with no project (written by versions before each project got
   * its own entry) covers Environments of projects it does not name, so nothing in it can be shown
   * to an account that has any hidden project: it is left out whole, with its count and its ids.
   */
  const hiddenEntryRule = (n: number) => `(
    (al.cloud_target_id IS NULL OR NOT (al.cloud_target_id = ANY($${n}::uuid[])))
    AND NOT (al.cloud_target_id IS NULL AND al.action = ANY('{${PROJECT_BOUND_INSTALL_ACTIONS.join(',')}}'::text[]))
    AND NOT EXISTS (SELECT 1 FROM environments he WHERE he.organization_id = al.organization_id
      AND he.id = al.environment_id AND he.cloud_target_id = ANY($${n}::uuid[]))
    AND NOT (al.application_id IS NOT NULL AND al.cloud_target_id IS NULL AND al.environment_id IS NULL
      AND EXISTS (SELECT 1 FROM hidden_apps ha WHERE ha.application_id = al.application_id
        AND (ha.visible_until IS NULL OR al.id > ha.visible_until)))
    AND (NOT (al.details ? 'deletionId')
      OR NOT ((al.details->>'deletionId') IN (SELECT deletion_id FROM hidden_deletions)))
    AND NOT EXISTS (SELECT 1 FROM cloud_targets hp WHERE hp.organization_id = al.organization_id
      AND hp.id = ANY($${n}::uuid[]) AND ${mentionsProjectIdSql('al.details::text', 'hp.project_id')}))`;
  /** True for an entry the account may see. Its parameters start at `$first` (`visibilityValues`). */
  const visibleEntry = (first: number) => {
    const rules: string[] = [];
    const h = hiddenAt(first);
    const v = viewerAt(first);
    if (h !== null) rules.push(hiddenEntryRule(h));
    if (v !== null) rules.push(creationEntryRule(v));
    return rules.length ? rules.join(' AND ') : 'TRUE';
  };
  /** What a "Create project" entry shows an account other than the one that asked: no billing account ID. */
  function forViewer(entry: AuditLogEntry): AuditLogEntry {
    if (viewerAccount === undefined || entry.action !== PROJECT_CREATED_ACTION || entry.actor.trim().toLowerCase() === viewerAccount) return entry;
    const details = entry.details && typeof entry.details === 'object' && !Array.isArray(entry.details)
      ? Object.fromEntries(Object.entries(entry.details as Record<string, unknown>).filter(([key]) => key !== 'billingAccount'))
      : entry.details;
    return { ...entry, details: details as AuditLogEntry['details'] };
  }
  /**
   * Makes each install answer or take-over in `entries` speak for every entry of the same click
   * the account may see: the Environments counted together, the install ids together, and
   * `projectCount`. An event of several projects names no single project.
   */
  async function mergeInstallEventEntries(entries: AuditLogEntry[]): Promise<void> {
    const events = new Map<string, AuditLogEntry>();
    for (const entry of entries) {
      const event = (entry.details as { installEvent?: unknown } | null)?.installEvent;
      if (typeof event === 'string' && (PROJECT_BOUND_INSTALL_ACTIONS as readonly string[]).includes(entry.action)) events.set(event, entry);
    }
    if (!events.size) return;
    const { rows } = await pool.query<{
      event: string; projects: number; environments: number; installIds: string[] | null; overrode: boolean; seenAt: string | null;
      covered: boolean; scope: string[] | null;
    }>(
      `WITH sib AS (
         SELECT al.details->>'installEvent' AS event, al.cloud_target_id, al.details
         FROM audit_log al
         WHERE al.organization_id = $1 AND al.action = ANY($3::text[])
           AND al.details->>'installEvent' = ANY($2::text[])
           AND al.cloud_target_id IS NOT NULL AND NOT (al.cloud_target_id = ANY($4::uuid[]))
       )
       SELECT s.event, count(DISTINCT s.cloud_target_id)::int AS projects,
         COALESCE(sum(CASE WHEN s.details->>'environmentCount' ~ '^[0-9]{1,6}$'
           THEN (s.details->>'environmentCount')::int ELSE 0 END), 0)::int AS environments,
         (SELECT array_agg(DISTINCT id ORDER BY id) FROM sib one
            CROSS JOIN LATERAL jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(one.details->'installIds') = 'array' THEN one.details->'installIds' ELSE '[]'::jsonb END) id
            WHERE one.event = s.event) AS "installIds",
         bool_or(COALESCE(s.details->>'overrodeCopyAnswer', '') = 'true') AS overrode,
         bool_or(COALESCE(s.details->>'coveredWhileHiddenFromActor', '') = 'true') AS covered,
         (SELECT array_agg(DISTINCT token ORDER BY token) FROM sib one
            CROSS JOIN LATERAL jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(one.details->'environmentScope') = 'array' THEN one.details->'environmentScope' ELSE '[]'::jsonb END) token
            WHERE one.event = s.event) AS scope,
         max(s.details->>'anotherInstallSeenAt') AS "seenAt"
       FROM sib s
       GROUP BY s.event`,
      [organizationId, [...events.keys()], [...PROJECT_BOUND_INSTALL_ACTIONS], hidden],
    );
    for (const row of rows) {
      const entry = events.get(row.event);
      if (!entry || row.projects < 2) continue;
      // Each project's entry says when another install was seen there: the merged entry gives the
      // latest of the projects this account reaches (the times are ISO text, which sorts by time).
      // What is true of one project only is said again for all of them: the Environments answered
      // for, and whether any was out of reach of the account that acted. Which entry the list
      // happened to pick does not show.
      const { coveredWhileHiddenFromActor: _covered, environmentScope: _scope, ...shared } = entry.details as Record<string, unknown>;
      entry.details = {
        ...shared,
        ...('anotherInstallSeenAt' in shared ? { anotherInstallSeenAt: row.seenAt } : {}),
        environmentCount: row.environments,
        installIds: row.installIds ?? [],
        projectCount: row.projects,
        ...(row.scope?.length ? { environmentScope: row.scope } : {}),
        ...(row.covered ? { coveredWhileHiddenFromActor: true } : {}),
        ...(row.overrode ? { overrodeCopyAnswer: true } : {}),
      };
      entry.cloudTargetId = null;
      entry.cloudTargetName = null;
      entry.cloudTargetProjectId = null;
    }
  }

  return {
    async query(rawFilter: AuditLogFilter | Record<string, unknown> | URLSearchParams = {}): Promise<AuditLogPage> {
      const filter = parseAuditLogFilter(rawFilter);
      const limit = filter.limit ?? DEFAULT_AUDIT_LOG_LIMIT;

      const conditions: string[] = ['al.organization_id = $1'];
      const values: unknown[] = [organizationId];
      const hiddenParam = hiddenAt(values.length + 1);
      if (visibilityValues().length) {
        conditions.push(visibleEntry(values.length + 1));
        values.push(...visibilityValues());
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
      // The entries of one click stand for each other only inside the same times (see below).
      let siblingWindow = '';
      if (filter.from) {
        values.push(filter.from);
        conditions.push(`al.occurred_at >= $${values.length}::timestamptz`);
        siblingWindow += ` AND sib.occurred_at >= $${values.length}::timestamptz`;
      }
      if (filter.to) {
        values.push(filter.to);
        conditions.push(`al.occurred_at <= $${values.length}::timestamptz`);
        siblingWindow += ` AND sib.occurred_at <= $${values.length}::timestamptz`;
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

      // One click on an install answer or a take-over writes one entry per project. A reader of
      // several of them gets one: the newest it may see, carrying what all of them say (below).
      // The entries of a click carry one time; those written before that was so may not, and then
      // a list narrowed to a time shows the click by the newest entry inside those times.
      // Not when the list is narrowed to one project, Environment or grouping: there each entry is its own.
      const mergeInstallEvents = !filter.applicationId && !filter.environmentId && !filter.cloudTargetId && !filter.detailRefs;
      if (mergeInstallEvents) {
        conditions.push(`CASE WHEN al.details ? 'installEvent' AND al.action = ANY('{${PROJECT_BOUND_INSTALL_ACTIONS.join(',')}}'::text[])
          THEN NOT EXISTS (SELECT 1 FROM audit_log sib
            WHERE sib.organization_id = al.organization_id AND sib.action = al.action AND sib.id > al.id
              AND sib.details->>'installEvent' = al.details->>'installEvent'
              ${siblingWindow}
              ${hiddenParam ? `AND sib.cloud_target_id IS NOT NULL AND NOT (sib.cloud_target_id = ANY($${hiddenParam}::uuid[]))` : ''})
          ELSE TRUE END`);
      }

      values.push(limit + 1);
      const sql = `${hiddenParam ? visibilityCte(hiddenParam) : ''}
        ${hiddenParam ? selectVisibleEntry(hiddenParam) : SELECT_AUDIT_ENTRY}
        WHERE ${conditions.join(' AND ')}
        ORDER BY al.id DESC
        LIMIT $${values.length}`;

      const { rows } = await pool.query<AuditLogRow>(sql, values);
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const entries = pageRows.map(toAuditLogEntry).map(forViewer);
      const nextCursor = hasMore && entries.length > 0 ? entries[entries.length - 1].id : null;
      if (mergeInstallEvents) await mergeInstallEventEntries(entries);

      return { entries, nextCursor };
    },

    /** The ids of every entry this account may see. For a caller that lists entries its own way. */
    async visibleEntryIds(): Promise<string[]> {
      const { rows } = await pool.query<{ id: string }>(
        `${visibilityCte(2)}
         SELECT al.id::text AS id FROM audit_log al WHERE al.organization_id = $1 AND ${visibleEntry(2)}`,
        [organizationId, ...visibilityValues()],
      );
      return rows.map(row => row.id);
    },

    async getAuditEntry(id: string): Promise<AuditLogEntry> {
      if (!isValidAuditEntryId(id)) {
        throw new AuditLogEntryNotFound(NOT_FOUND_MESSAGE);
      }
      const { rows: [row] } = await pool.query<AuditLogRow>(
        `${visibilityCte(3)}
         ${selectVisibleEntry(3)}
         WHERE al.organization_id = $1 AND al.id = $2::bigint AND ${visibleEntry(3)}`,
        [organizationId, id, ...visibilityValues()],
      );
      if (!row) {
        throw new AuditLogEntryNotFound(NOT_FOUND_MESSAGE);
      }
      // An entry of an install answer or a take-over opens as the whole click, as the list shows it.
      const entry = forViewer(toAuditLogEntry(row));
      await mergeInstallEventEntries([entry]);
      return entry;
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
             AND NOT (ct.id = ANY($8::uuid[]))
           UNION ALL
           SELECT 'environment', e.id::text, 'ok' FROM environments e
           WHERE e.organization_id = $1 AND e.id = ANY($3::uuid[])
             AND NOT (e.cloud_target_id = ANY($8::uuid[]))
           UNION ALL
           SELECT 'deployment', d.id::text, 'ok' FROM deployments d
           JOIN environments e ON e.organization_id = d.organization_id AND e.id = d.environment_id
           WHERE d.organization_id = $1 AND d.id = ANY($4::uuid[])
             AND NOT (e.cloud_target_id = ANY($8::uuid[]))
           UNION ALL
           SELECT 'operation', o.id::text, 'ok' FROM operations o
           WHERE o.organization_id = $1 AND o.id = ANY($5::uuid[])
             AND NOT (o.cloud_target_id = ANY($8::uuid[]))
           UNION ALL
           SELECT 'resource', kinds.kind || ':managed:' || mr.id::text, 'ok' FROM managed_resources mr
           JOIN environments e ON e.organization_id = mr.organization_id AND e.id = mr.environment_id
           CROSS JOIN LATERAL (VALUES (mr.resource_type), ('*')) AS kinds(kind)
           WHERE mr.organization_id = $1 AND mr.id = ANY($6::uuid[]) AND mr.released_at IS NULL
             AND NOT (e.cloud_target_id = ANY($8::uuid[]))
             -- A removed Job, Database, Secret or Bucket keeps its row (healthy, nothing applied) but its
             -- page 404s, as it is no longer listed. The Service page still opens such a row.
             AND (mr.resource_type = 'service' OR mr.status <> 'healthy' OR mr.applied_spec IS NOT NULL)
           UNION ALL
           SELECT 'resource', er.resource_type || ':external:' || er.id::text, 'ok' FROM external_resources er
           JOIN cloud_targets ct ON ct.organization_id = er.organization_id AND ct.id = er.cloud_target_id
           WHERE er.organization_id = $1 AND er.id = ANY($7::uuid[])
             AND NOT (ct.id = ANY($8::uuid[]))`,
          [organizationId, projects, environments, deployments, operations, managed, external, hidden],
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
      const visibleParams = [organizationId, ...visibilityValues()];
      const [actionsRes, outcomesRes, appsRes, envsRes, targetsRes] = await Promise.all([
        pool.query<{ action: string }>(
          `${visibilityCte(2)}
           SELECT DISTINCT al.action
           FROM audit_log al
           WHERE al.organization_id = $1 AND ${visibleEntry(2)}
           ORDER BY al.action ASC`,
          visibleParams,
        ),
        pool.query<{ outcome: string }>(
          `${visibilityCte(2)}
           SELECT DISTINCT al.outcome
           FROM audit_log al
           WHERE al.organization_id = $1 AND ${visibleEntry(2)}
           ORDER BY al.outcome ASC`,
          visibleParams,
        ),
        pool.query<{ id: string; name: string }>(
          `SELECT a.id, a.name FROM applications a WHERE a.organization_id = $1
             AND ${visibleApplicationSql('a', '$2')}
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
