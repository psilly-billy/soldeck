/**
 * Which stored projects the signed-in Google account can reach (round 21).
 *
 * Soldeck acts as one Google account, and that account sees exactly what Google lets it see. A
 * project somebody added while signed in as another account stays in Soldeck's database, but it is
 * shown, and worked on, only while the signed-in account can reach it in Google Cloud.
 *
 * "Can reach" means Google answers `projects.get` for the project when asked as that account (an
 * active project, or a deleted one Google still keeps). The answer is remembered per account in
 * `account_project_reach` for 15 minutes, so the web app and the worker share it and Google is
 * not asked on every request. Nothing here changes anything in Google Cloud or deletes anything
 * Soldeck stores: a hidden project is there again, with its history, when an account that can
 * reach it signs in.
 */
import type { Pool } from 'pg';
import type { GoogleProjectLifecycle } from '../../core/src/project-deletion';

/** An answer from Google is reused for 15 minutes. */
export const PROJECT_REACH_TTL_MS = 15 * 60_000;
/** Projects asked about at the same time. */
const PROBE_CONCURRENCY = 4;

/** The Cloud Target ids hidden from whoever a database call is made for (none for a bare Organization id: the worker and tests). */
export function hiddenTargetsOf(scope: string | { hiddenCloudTargetIds?: readonly string[] }): string[] {
  return typeof scope === 'string' ? [] : [...(scope.hiddenCloudTargetIds ?? [])];
}

/** The one Google call reach needs: `ProjectLifecyclePort.readProject` (never throws). */
export interface ProjectReachProbe {
  readProject(projectId: string, signal?: AbortSignal): Promise<GoogleProjectLifecycle>;
}

export interface ProjectReach {
  account: string;
  /** Cloud Target ids of stored projects the account cannot reach. */
  hiddenCloudTargetIds: string[];
  /** Their GCP project ids. */
  hiddenProjectIds: string[];
}

interface ReachRow {
  id: string;
  project_id: string;
  google_deleted_at: Date | null;
  google_deleted_by: string | null;
  reachable: boolean | null;
  checked_at: Date | null;
  seen_at: Date | null;
}

function normalizeAccount(account: string): string {
  return account.trim().toLowerCase();
}

const inFlight = new Map<string, Promise<boolean | null>>();

/** Asks Google once per account and project at a time. Null: Google could not be asked. */
function probe(pool: Pool, port: ProjectReachProbe, account: string, projectId: string): Promise<boolean | null> {
  const key = `${account}\n${projectId}`;
  const running = inFlight.get(key);
  if (running) return running;
  const check = (async () => {
    let state: GoogleProjectLifecycle['state'];
    try {
      state = (await port.readProject(projectId)).state;
    } catch {
      state = 'UNKNOWN';
    }
    if (state === 'UNKNOWN') return null;
    const reachable = state === 'ACTIVE' || state === 'DELETE_REQUESTED';
    await pool.query(
      `INSERT INTO account_project_reach (account, project_id, reachable, checked_at, seen_at)
       VALUES ($1, $2, $3, clock_timestamp(), CASE WHEN $3 THEN clock_timestamp() END)
       ON CONFLICT (account, project_id) DO UPDATE SET reachable = EXCLUDED.reachable, checked_at = EXCLUDED.checked_at,
         seen_at = COALESCE(EXCLUDED.seen_at, account_project_reach.seen_at)`,
      [account, projectId, reachable],
    );
    return reachable;
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, check);
  return check;
}

/**
 * The stored projects `account` cannot reach. Asks Google (through `port`) about every stored
 * project with no answer for this account or an answer older than 15 minutes, and waits for those
 * answers: nothing about a project is shown before Google said the account can reach it.
 *
 * - Google could not be asked: the last answer for this account stands; with no earlier answer
 *   the project stays hidden and is asked about again on the next call.
 * - A project deleted in Google Cloud stays visible, as a deleted project, to the account that
 *   deleted it from Soldeck and to every account that could reach it before, also after Google
 *   has deleted it for good (then Google shows it to nobody).
 */
export async function resolveProjectReach(
  pool: Pool,
  port: ProjectReachProbe,
  organizationId: string,
  account: string,
  options: { refresh?: boolean; now?: number } = {},
): Promise<ProjectReach> {
  const key = normalizeAccount(account);
  const now = options.now ?? Date.now();
  const { rows } = await pool.query<ReachRow>(
    `SELECT t.id, t.project_id, t.google_deleted_at, t.google_deleted_by, r.reachable, r.checked_at, r.seen_at
     FROM cloud_targets t
     LEFT JOIN account_project_reach r ON r.account = $2 AND r.project_id = t.project_id
     WHERE t.organization_id = $1`,
    [organizationId, key],
  );
  const byProject = new Map<string, ReachRow>();
  for (const row of rows) if (!byProject.has(row.project_id)) byProject.set(row.project_id, row);

  const reachable = new Map<string, boolean>();
  const due: string[] = [];
  for (const [projectId, row] of byProject) {
    const age = row.checked_at ? now - row.checked_at.getTime() : Infinity;
    const fresh = row.reachable !== null && age >= 0 && age < PROJECT_REACH_TTL_MS;
    reachable.set(projectId, row.reachable === true);
    if (options.refresh || !fresh) due.push(projectId);
  }
  for (let index = 0; index < due.length; index += PROBE_CONCURRENCY) {
    await Promise.all(due.slice(index, index + PROBE_CONCURRENCY).map(async projectId => {
      const answer = await probe(pool, port, key, projectId);
      if (answer !== null) reachable.set(projectId, answer);
    }));
  }

  const hiddenCloudTargetIds: string[] = [];
  const hiddenProjectIds = new Set<string>();
  for (const row of rows) {
    if (reachable.get(row.project_id)) continue;
    const knownDeleted = row.google_deleted_at !== null &&
      (byProject.get(row.project_id)?.seen_at != null || normalizeAccount(row.google_deleted_by ?? '') === key);
    if (knownDeleted) continue;
    hiddenCloudTargetIds.push(row.id);
    hiddenProjectIds.add(row.project_id);
  }
  // A project id is hidden only when no stored row of it is visible.
  for (const row of rows) if (!hiddenCloudTargetIds.includes(row.id)) hiddenProjectIds.delete(row.project_id);
  return { account: key, hiddenCloudTargetIds, hiddenProjectIds: [...hiddenProjectIds] };
}

/**
 * Sign-out: what Soldeck remembered about the account's reach counts as old, so Google is asked
 * again at the next sign-in. `seen_at` is kept (it only says a deleted project was once reachable).
 */
export async function expireProjectReach(pool: Pool, account: string): Promise<void> {
  await pool.query(`UPDATE account_project_reach SET checked_at = 'epoch' WHERE account = $1`, [normalizeAccount(account)]);
}

/**
 * The Cloud Targets behind ids a request or a queued job names. Each id is looked up in every
 * table whose rows belong to a project; an Application belongs to the projects of its Environments.
 * Ids that name nothing are absent from the answer.
 */
export async function cloudTargetsOfEntities(pool: Pool, organizationId: string, ids: readonly string[]): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  if (!ids.length) return found;
  const { rows } = await pool.query<{ id: string; cloud_target_id: string }>(
    `WITH wanted AS (SELECT DISTINCT unnest($2::uuid[]) AS id)
     SELECT w.id, x.cloud_target_id FROM wanted w JOIN LATERAL (
       SELECT t.id AS cloud_target_id FROM cloud_targets t WHERE t.id = w.id AND t.organization_id = $1
       UNION ALL SELECT e.cloud_target_id FROM environments e WHERE e.id = w.id AND e.organization_id = $1
       UNION ALL SELECT e.cloud_target_id FROM environments e WHERE e.application_id = w.id AND e.organization_id = $1
       UNION ALL SELECT e.cloud_target_id FROM application_deletions d JOIN environments e ON e.application_id = d.application_id
         WHERE d.id = w.id AND d.organization_id = $1
       UNION ALL SELECT e.cloud_target_id FROM managed_resources m JOIN environments e ON e.id = m.environment_id
         WHERE m.id = w.id AND m.organization_id = $1
       UNION ALL SELECT x.cloud_target_id FROM external_resources x WHERE x.id = w.id AND x.organization_id = $1
       UNION ALL SELECT o.cloud_target_id FROM operations o WHERE o.id = w.id AND o.organization_id = $1
       UNION ALL SELECT o.cloud_target_id FROM operation_transfer_grants g JOIN operations o ON o.id = g.operation_id
         WHERE g.id = w.id AND g.organization_id = $1
       UNION ALL SELECT e.cloud_target_id FROM deployments d JOIN environments e ON e.id = d.environment_id
         WHERE d.id = w.id AND d.organization_id = $1
       UNION ALL SELECT e.cloud_target_id FROM structural_changes c JOIN environments e ON e.id = c.environment_id
         WHERE c.id = w.id AND c.organization_id = $1
       UNION ALL SELECT e.cloud_target_id FROM environment_teardowns d JOIN environments e ON e.id = d.environment_id
         WHERE d.id = w.id AND d.organization_id = $1
       UNION ALL SELECT e.cloud_target_id FROM blueprint_launches b JOIN environments e ON e.id = b.environment_id
         WHERE b.id = w.id AND b.organization_id = $1
       UNION ALL SELECT c.cloud_target_id FROM resource_ownership_changes c WHERE c.id = w.id AND c.organization_id = $1
       UNION ALL SELECT m.cloud_target_id FROM database_admin_mutations m WHERE m.id = w.id AND m.organization_id = $1
       UNION ALL SELECT b.cloud_target_id FROM database_backups b WHERE b.id = w.id AND b.organization_id = $1
       UNION ALL SELECT d.cloud_target_id FROM drift_review_items d WHERE d.id = w.id AND d.organization_id = $1
       UNION ALL SELECT d.cloud_target_id FROM discovery_runs d WHERE d.discovery_id = w.id AND d.organization_id = $1
       UNION ALL SELECT a.cloud_target_id FROM cloud_audits a WHERE a.id = w.id AND a.organization_id = $1
       UNION ALL SELECT i.cloud_target_id FROM iam_mutation_requests i WHERE i.id = w.id AND i.organization_id = $1
     ) x ON true`,
    [organizationId, [...new Set(ids)]],
  );
  for (const row of rows) {
    const targets = found.get(row.id) ?? [];
    if (!targets.includes(row.cloud_target_id)) targets.push(row.cloud_target_id);
    found.set(row.id, targets);
  }
  return found;
}

/** The tables `cloudTargetsOfEntities` looks an id up in. A test checks no table with rows of a project is missing. */
export const PROJECT_SCOPED_ID_TABLES = [
  'cloud_targets', 'environments', 'applications', 'application_deletions', 'managed_resources', 'external_resources',
  'operations', 'operation_transfer_grants', 'deployments', 'structural_changes', 'environment_teardowns', 'blueprint_launches',
  'resource_ownership_changes', 'database_admin_mutations', 'database_backups', 'drift_review_items', 'discovery_runs',
  'cloud_audits', 'iam_mutation_requests',
  // Keyed by the sync's `discovery_id`, which `discovery_runs` answers for.
  'discovery_snapshots', 'discovery_comparisons',
] as const;

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Every UUID inside the strings of a value (a parsed request body, a job's data), at any depth. */
export function collectUuids(value: unknown, into = new Set<string>(), depth = 0): Set<string> {
  if (typeof value === 'string') {
    for (const match of value.match(UUID_PATTERN) ?? []) into.add(match.toLowerCase());
  } else if (value && typeof value === 'object' && depth < 8) {
    for (const [key, entry] of Object.entries(value)) {
      collectUuids(key, into, depth + 1);
      collectUuids(entry, into, depth + 1);
    }
  }
  return into;
}

/** Every string inside a value, at any depth (to find a hidden project's id in a request). */
export function collectStrings(value: unknown, into = new Set<string>(), depth = 0): Set<string> {
  if (typeof value === 'string') into.add(value);
  else if (value && typeof value === 'object' && depth < 8) {
    for (const entry of Object.values(value)) collectStrings(entry, into, depth + 1);
  }
  return into;
}

/**
 * The ids among `ids` that name something only in hidden projects: every project the thing
 * belongs to is one of `hiddenCloudTargetIds`. An Application with an Environment in a reachable
 * project is not hidden (its hidden Environments are).
 */
export async function hiddenEntityIds(
  pool: Pool, organizationId: string, ids: readonly string[], hiddenCloudTargetIds: readonly string[],
): Promise<string[]> {
  if (!ids.length || !hiddenCloudTargetIds.length) return [];
  const hidden = new Set(hiddenCloudTargetIds);
  const targets = await cloudTargetsOfEntities(pool, organizationId, ids);
  return [...targets].filter(([, of]) => of.length > 0 && of.every(target => hidden.has(target))).map(([id]) => id);
}
