/**
 * Which stored projects the signed-in Google account can reach.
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
import type { Pool, PoolClient } from 'pg';
import type { GoogleProjectLifecycle } from '../../core/src/project-deletion';

/** An answer from Google is reused for 15 minutes. */
export const PROJECT_REACH_TTL_MS = 15 * 60_000;
/**
 * How far ahead of this process's clock a stored `checked_at` may be and still count. It is written with the
 * database's clock (clock_timestamp()) and judged with Date.now(): the two differ by a few milliseconds on one
 * computer (more with a database elsewhere), and a row written a moment ago must not read as from the future.
 */
export const REACH_CLOCK_SLACK_MS = 5_000;

/** Whether a stored answer is recent enough to reuse at `now`. */
export function reachIsFresh(row: { reachable: boolean | null; checked_at: Date | null }, now: number): boolean {
  const age = row.checked_at ? now - row.checked_at.getTime() : Infinity;
  return row.reachable !== null && age > -REACH_CLOCK_SLACK_MS && age < PROJECT_REACH_TTL_MS;
}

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
    const fresh = reachIsFresh(row, now);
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

const PLAN_UUID_REGEX = `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`;

/**
 * SQL SELECT yielding the `cloud_target_id`s an Application belongs to right now: the projects of
 * its Environments, or — when it has no Environments — any stored project whose GCP `project_id`
 * equals the Application's name. Shared by the central guard, Application lists, and Activity so
 * the rule cannot drift.
 */
export function applicationCloudTargetsSql(orgExpr: string, appIdExpr: string): string {
  return `SELECT e.cloud_target_id FROM environments e
      WHERE e.organization_id = ${orgExpr} AND e.application_id = ${appIdExpr}
    UNION ALL
    SELECT ct.id AS cloud_target_id FROM applications app_row
    JOIN cloud_targets ct ON ct.organization_id = app_row.organization_id AND ct.project_id = app_row.name
    WHERE app_row.organization_id = ${orgExpr} AND app_row.id = ${appIdExpr}
      AND NOT EXISTS (SELECT 1 FROM environments e
        WHERE e.organization_id = app_row.organization_id AND e.application_id = app_row.id)`;
}

/**
 * SQL predicate that is true when the Application row `appAlias` is visible to an account whose
 * hidden Cloud Target ids are in `hiddenParam` (a `uuid[]` parameter). An Application is hidden
 * only when it belongs to at least one project and every project it belongs to is hidden.
 */
export function visibleApplicationSql(appAlias: string, hiddenParam: string): string {
  return `NOT COALESCE((SELECT bool_and(act.cloud_target_id = ANY(${hiddenParam}::uuid[]))
    FROM (${applicationCloudTargetsSql(`${appAlias}.organization_id`, `${appAlias}.id`)}) act), false)`;
}

/**
 * SQL SELECT yielding the `cloud_target_id`s an `application_deletions` row covers: the entries of
 * its stored plan (`plan->'environments'`) that name a project, or, when no entry does (no list,
 * an empty list, a list that is not an array, or a list of entries without a usable
 * `cloudTargetId`), the projects of the grouping's Environments.
 *
 * With `onlyUnfinished`, entries whose records are already removed (`recordsRemoved` is `true`)
 * are left out: used by `projectDeletionBlockers`, so a project whose own part of a deletion
 * spanning several projects is done is not blocked by another project's failure. The value is
 * compared as JSON, so anything but the boolean `true` (a text, a number, nothing) counts as "not
 * removed" and cannot make the query fail.
 */
export function deletionPlanCloudTargetsSql(
  deletionAlias: string,
  options: { onlyUnfinished?: boolean } = {},
): string {
  const entries = `jsonb_array_elements(
      CASE WHEN jsonb_typeof(${deletionAlias}.plan->'environments') = 'array'
        THEN ${deletionAlias}.plan->'environments' ELSE '[]'::jsonb END
    )`;
  const usable = `jsonb_typeof(env) = 'object' AND env->>'cloudTargetId' ~* '${PLAN_UUID_REGEX}'`;
  const unfinished = options.onlyUnfinished ? ` AND env->'recordsRemoved' IS DISTINCT FROM 'true'::jsonb` : '';
  return `SELECT (env->>'cloudTargetId')::uuid AS cloud_target_id
    FROM ${entries} env
    WHERE ${usable}${unfinished}
    UNION ALL
    SELECT e.cloud_target_id
    FROM environments e
    WHERE e.organization_id = ${deletionAlias}.organization_id
      AND e.application_id = ${deletionAlias}.application_id
      AND NOT EXISTS (SELECT 1 FROM ${entries} env WHERE ${usable})`;
}

interface EntityTargets {
  targets: string[];
  /** True for runs that are all-or-nothing for the reader (hidden if any project in them is hidden). */
  hideIfAny: boolean;
}

async function resolveEntityTargets(pool: Pool | PoolClient, organizationId: string, ids: readonly string[]): Promise<Map<string, EntityTargets>> {
  const found = new Map<string, EntityTargets>();
  if (!ids.length) return found;
  const { rows } = await pool.query<{ id: string; cloud_target_id: string; hide_if_any: boolean }>(
    `WITH wanted AS (SELECT DISTINCT unnest($2::uuid[]) AS id)
     SELECT w.id, x.cloud_target_id, x.hide_if_any FROM wanted w JOIN LATERAL (
       SELECT t.id AS cloud_target_id, FALSE AS hide_if_any FROM cloud_targets t WHERE t.id = w.id AND t.organization_id = $1
       UNION ALL SELECT e.cloud_target_id, FALSE FROM environments e WHERE e.id = w.id AND e.organization_id = $1
       UNION ALL SELECT act.cloud_target_id, FALSE FROM (${applicationCloudTargetsSql('$1', 'w.id')}) act
       UNION ALL SELECT dp.cloud_target_id, TRUE FROM application_deletions d
         CROSS JOIN LATERAL (${deletionPlanCloudTargetsSql('d')}) dp
         WHERE d.id = w.id AND d.organization_id = $1
       UNION ALL SELECT e.cloud_target_id, FALSE FROM managed_resources m JOIN environments e ON e.id = m.environment_id
         WHERE m.id = w.id AND m.organization_id = $1
       UNION ALL SELECT x.cloud_target_id, FALSE FROM external_resources x WHERE x.id = w.id AND x.organization_id = $1
       UNION ALL SELECT o.cloud_target_id, FALSE FROM operations o WHERE o.id = w.id AND o.organization_id = $1
       UNION ALL SELECT o.cloud_target_id, FALSE FROM operation_transfer_grants g JOIN operations o ON o.id = g.operation_id
         WHERE g.id = w.id AND g.organization_id = $1
       UNION ALL SELECT e.cloud_target_id, FALSE FROM deployments d JOIN environments e ON e.id = d.environment_id
         WHERE d.id = w.id AND d.organization_id = $1
       UNION ALL SELECT e.cloud_target_id, FALSE FROM structural_changes c JOIN environments e ON e.id = c.environment_id
         WHERE c.id = w.id AND c.organization_id = $1
       UNION ALL SELECT e.cloud_target_id, FALSE FROM environment_teardowns d JOIN environments e ON e.id = d.environment_id
         WHERE d.id = w.id AND d.organization_id = $1
       UNION ALL SELECT e.cloud_target_id, FALSE FROM blueprint_launches b JOIN environments e ON e.id = b.environment_id
         WHERE b.id = w.id AND b.organization_id = $1
       UNION ALL SELECT c.cloud_target_id, FALSE FROM resource_ownership_changes c WHERE c.id = w.id AND c.organization_id = $1
       UNION ALL SELECT m.cloud_target_id, FALSE FROM database_admin_mutations m WHERE m.id = w.id AND m.organization_id = $1
       UNION ALL SELECT b.cloud_target_id, FALSE FROM database_backups b WHERE b.id = w.id AND b.organization_id = $1
       UNION ALL SELECT d.cloud_target_id, FALSE FROM drift_review_items d WHERE d.id = w.id AND d.organization_id = $1
       UNION ALL SELECT d.cloud_target_id, FALSE FROM discovery_runs d WHERE d.discovery_id = w.id AND d.organization_id = $1
       UNION ALL SELECT a.cloud_target_id, FALSE FROM cloud_audits a WHERE a.id = w.id AND a.organization_id = $1
       UNION ALL SELECT i.cloud_target_id, FALSE FROM iam_mutation_requests i WHERE i.id = w.id AND i.organization_id = $1
       UNION ALL SELECT p.cloud_target_id, FALSE FROM agent_proposals p WHERE p.id = w.id AND p.organization_id = $1
     ) x ON true`,
    [organizationId, [...new Set(ids)]],
  );
  for (const row of rows) {
    const entry = found.get(row.id) ?? { targets: [], hideIfAny: false };
    if (!entry.targets.includes(row.cloud_target_id)) entry.targets.push(row.cloud_target_id);
    if (row.hide_if_any) entry.hideIfAny = true;
    found.set(row.id, entry);
  }
  return found;
}

/**
 * The Cloud Targets behind ids a request or a queued job names. Each id is looked up in every
 * table whose rows belong to a project; an Application belongs to the projects of its Environments
 * (or, when empty, any stored project whose project id equals its name), and an Application
 * deletion belongs to the projects in its stored plan. Ids that name nothing are absent from the answer.
 */
export async function cloudTargetsOfEntities(pool: Pool, organizationId: string, ids: readonly string[]): Promise<Map<string, string[]>> {
  const resolved = await resolveEntityTargets(pool, organizationId, ids);
  const found = new Map<string, string[]>();
  for (const [id, entry] of resolved) found.set(id, entry.targets);
  return found;
}

/** The tables `cloudTargetsOfEntities` looks an id up in. A test checks no table with rows of a project is missing. */
export const PROJECT_SCOPED_ID_TABLES = [
  'cloud_targets', 'environments', 'applications', 'application_deletions', 'managed_resources', 'external_resources',
  'operations', 'operation_transfer_grants', 'deployments', 'structural_changes', 'environment_teardowns', 'blueprint_launches',
  'resource_ownership_changes', 'database_admin_mutations', 'database_backups', 'drift_review_items', 'discovery_runs',
  'cloud_audits', 'iam_mutation_requests', 'agent_proposals',
  // Keyed by the sync's `discovery_id`, which `discovery_runs` answers for.
  'discovery_snapshots', 'discovery_comparisons',
] as const;

/**
 * The tables an id can be looked up in by itself: every table of `PROJECT_SCOPED_ID_TABLES` that
 * has its own id column (`discovery_runs` by `discovery_id`, the others by `id`).
 */
export const SCOPED_ROW_TABLES = [
  'cloud_targets', 'environments', 'applications', 'application_deletions', 'managed_resources', 'external_resources',
  'operations', 'operation_transfer_grants', 'deployments', 'structural_changes', 'environment_teardowns', 'blueprint_launches',
  'resource_ownership_changes', 'database_admin_mutations', 'database_backups', 'drift_review_items', 'discovery_runs',
  'cloud_audits', 'iam_mutation_requests', 'agent_proposals',
] as const satisfies readonly (typeof PROJECT_SCOPED_ID_TABLES)[number][];

export type ScopedRowTable = (typeof SCOPED_ROW_TABLES)[number];

/** An id a request addresses a stored row with, and the tables that row may be in. */
export interface AddressedId {
  id: string;
  tables: readonly ScopedRowTable[];
}

/**
 * The entries of `addressed` that name no row: the id is in none of the tables listed for it (in
 * this Organization). Only the tables the entries name are asked, each for its own ids by its
 * primary key, in one statement: an address names one or two tables, so this is one or two index
 * lookups whatever the number of scoped tables. The central guard (apps/web/src/project-scope.ts)
 * answers such a request exactly as it answers one that names a row of a project the account
 * cannot reach.
 */
export async function missingAddressedIds(
  pool: Pool, organizationId: string, addressed: readonly AddressedId[],
): Promise<AddressedId[]> {
  if (!addressed.length) return [];
  const idsOfTable = new Map<ScopedRowTable, Set<string>>();
  for (const entry of addressed) {
    for (const table of entry.tables) {
      const ids = idsOfTable.get(table) ?? new Set<string>();
      ids.add(entry.id);
      idsOfTable.set(table, ids);
    }
  }
  const found = new Set<string>();
  // Table names come from `SCOPED_ROW_TABLES`, never from the request.
  const tables = SCOPED_ROW_TABLES.filter(table => idsOfTable.has(table));
  if (tables.length) {
    const { rows } = await pool.query<{ id: string; tbl: string }>(
      tables.map((table, index) => missingLookupSql(table, index + 2)).join('\n      UNION ALL\n      '),
      [organizationId, ...tables.map(table => [...idsOfTable.get(table)!])],
    );
    for (const row of rows) found.add(`${row.id}\n${row.tbl}`);
  }
  return addressed.filter(entry => !entry.tables.some(table => found.has(`${entry.id}\n${table}`)));
}

/**
 * The lookup of one table's ids by its primary key (`discovery_runs` by `discovery_id`, every
 * other table by `id`); the Organization is compared on the rows the key finds.
 */
export function missingLookupSql(table: ScopedRowTable, parameter: number): string {
  const key = table === 'discovery_runs' ? 'discovery_id' : 'id';
  return `SELECT r.${key}::text AS id, '${table}' AS tbl FROM ${table} r
        WHERE r.${key} = ANY($${parameter}::uuid[]) AND r.organization_id = $1`;
}

/** A UUID in its usual spelling, anywhere in a text. */
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/**
 * A UUID in every other spelling PostgreSQL reads as the same id: with the hyphens left out, or
 * with a hyphen after any group of four digits (upper case and braces are covered by both
 * patterns). Only as a whole run of digits, so a longer hexadecimal value, such as a commit SHA,
 * is not cut into ids.
 */
const LOOSE_UUID_PATTERN = /(?<![0-9a-f])[0-9a-f]{4}(?:-?[0-9a-f]{4}){7}(?![0-9a-f])/gi;

/** A whole text that is one UUID in a spelling PostgreSQL accepts (braces taken off first). */
const WHOLE_UUID_PATTERN = /^[0-9a-f]{4}(?:-?[0-9a-f]{4}){7}$/i;

/** The usual spelling of a UUID written in any spelling PostgreSQL accepts. */
export function canonicalUuid(text: string): string {
  const digits = text.replace(/[^0-9a-f]/gi, '').toLowerCase();
  return `${digits.slice(0, 8)}-${digits.slice(8, 12)}-${digits.slice(12, 16)}-${digits.slice(16, 20)}-${digits.slice(20, 32)}`;
}

/**
 * Every string inside a value, keys and values, at any depth. A loop over its own list, so a value
 * nested thousands of levels deep costs no call stack and nothing in it is skipped; a value that
 * contains itself is visited once.
 */
function eachString(value: unknown, visit: (text: string) => void): void {
  const pending: unknown[] = [value];
  const seen = new Set<object>();
  while (pending.length) {
    const next = pending.pop();
    if (typeof next === 'string') visit(next);
    else if (next && typeof next === 'object' && !seen.has(next)) {
      seen.add(next);
      const isArray = Array.isArray(next);
      for (const [key, entry] of Object.entries(next)) {
        if (!isArray) visit(key);
        pending.push(entry);
      }
    }
  }
}

/**
 * Every UUID inside the strings of a value (a parsed request body, a job's data), keys and values,
 * at any depth, in its usual spelling. An id written another way names the same row in the
 * database, so it is found here too.
 */
export function collectUuids(value: unknown, into = new Set<string>()): Set<string> {
  eachString(value, text => {
    for (const pattern of [UUID_PATTERN, LOOSE_UUID_PATTERN]) {
      for (const match of text.match(pattern) ?? []) into.add(canonicalUuid(match));
    }
  });
  return into;
}

/** Every string inside a value, keys and values, at any depth (to find a hidden project's id in a request). */
export function collectStrings(value: unknown, into = new Set<string>()): Set<string> {
  eachString(value, text => into.add(text));
  return into;
}

/** Adds the UUIDs in `text`, in their usual spelling, to `into`. */
function addUuids(text: string, into: Set<string>): void {
  for (const pattern of [UUID_PATTERN, LOOSE_UUID_PATTERN]) {
    for (const match of text.match(pattern) ?? []) into.add(canonicalUuid(match));
  }
}

/** The UUIDs in a string, or in each string of a list of strings; nothing for any other value. */
function uuidsOfValue(value: unknown): Set<string> {
  const found = new Set<string>();
  if (typeof value === 'string') addUuids(value, found);
  else if (Array.isArray(value)) for (const entry of value) if (typeof entry === 'string') addUuids(entry, found);
  return found;
}

/** What an object key of a request body is to the request check (apps/web/src/project-scope.ts). */
export type BodyFieldRule =
  /** The id of the row to act on, and the tables that row may be in. */
  | { readonly address: readonly ScopedRowTable[] }
  /** An id the handler only selects with, or one that is no row of a project: its value is set aside. */
  | { readonly setAside: true }
  | null;

/** True for a string and for a list of strings: the only shapes an id or a list of ids is sent in. */
function isTextOrTexts(value: unknown): value is string | string[] {
  return typeof value === 'string' || (Array.isArray(value) && value.every(entry => typeof entry === 'string'));
}

/**
 * Everything a parsed request body names, in ONE walk over it: every string (keys and values, at
 * any depth) into `strings`, every UUID in those strings into `ids`, and, for each object key
 * `ruleOfKey` knows:
 * - an address: the UUIDs of its value (a string or a list of strings) into `addressed`, with the
 *   tables that field names a row of. The value is read like every other value as well.
 * - a key set aside: when its value is a string or a list of strings, its UUIDs go into `setAside`
 *   and not into `ids` (its strings are still kept). An object or a nested list under that key is
 *   read like the rest, so nothing can be hidden deeper under such a key.
 * A loop, like `eachString`: no depth limit, nothing skipped, a value that contains itself visited once.
 */
export function collectRequestNames(
  value: unknown,
  into: { strings: Set<string>; ids: Set<string>; addressed: AddressedId[]; setAside: Set<string> },
  ruleOfKey: (key: string) => BodyFieldRule,
): void {
  const visit = (text: string) => {
    into.strings.add(text);
    addUuids(text, into.ids);
  };
  const pending: unknown[] = [value];
  const seen = new Set<object>();
  while (pending.length) {
    const next = pending.pop();
    if (typeof next === 'string') visit(next);
    else if (next && typeof next === 'object' && !seen.has(next)) {
      seen.add(next);
      const isArray = Array.isArray(next);
      for (const [key, entry] of Object.entries(next)) {
        if (!isArray) {
          visit(key);
          const rule = ruleOfKey(key);
          if (rule && 'address' in rule) for (const id of uuidsOfValue(entry)) into.addressed.push({ id, tables: rule.address });
          if (rule && 'setAside' in rule && isTextOrTexts(entry)) {
            for (const text of typeof entry === 'string' ? [entry] : entry) into.strings.add(text);
            for (const id of uuidsOfValue(entry)) into.setAside.add(id);
            continue;
          }
        }
        pending.push(entry);
      }
    }
  }
}

/**
 * The ids among `ids` that are hidden from an account that cannot reach `hiddenCloudTargetIds`.
 * An Application with an Environment in a reachable project stays visible (its hidden Environments
 * do not); an Application deletion run is all or nothing and is hidden if any Environment in its
 * plan is in a hidden project.
 */
export async function hiddenEntityIds(
  pool: Pool | PoolClient, organizationId: string, ids: readonly string[], hiddenCloudTargetIds: readonly string[],
): Promise<string[]> {
  if (!ids.length || !hiddenCloudTargetIds.length) return [];
  const hidden = new Set(hiddenCloudTargetIds);
  const resolved = await resolveEntityTargets(pool, organizationId, ids);
  return [...resolved]
    .filter(([, entry]) => entry.targets.length > 0
      && (entry.hideIfAny ? entry.targets.some(target => hidden.has(target)) : entry.targets.every(target => hidden.has(target))))
    .map(([id]) => id);
}

/**
 * True when `id` names a row of a project that is hidden from whoever `scope` is. For a store that
 * is handed an id: it answers for such a row exactly as for an id that names nothing, before it
 * reads the row. (The request check in front of the routes refuses these ids first; a store does
 * not count on that.)
 *
 * An id that is not text (a Buffer, an object PostgreSQL turns into text, a number) is answered as
 * hidden whenever the scope hides anything: PostgreSQL may still read it as the id of a hidden row,
 * and this cannot tell. So such an id is refused like an id that names nothing, whatever it names.
 */
export async function isHiddenFrom(
  db: Pool | PoolClient, scope: string | { organizationId: string; hiddenCloudTargetIds?: readonly string[] }, id: string,
): Promise<boolean> {
  const hidden = hiddenTargetsOf(scope);
  if (typeof scope === 'string' || !hidden.length) return false;
  if (typeof id !== 'string') return true;
  // PostgreSQL reads an id in braces, in capitals or without some hyphens as the same row; so does this.
  const bare = id.replace(/^\{([\s\S]*)\}$/, '$1');
  if (!WHOLE_UUID_PATTERN.test(bare)) return false;
  return (await hiddenEntityIds(db, scope.organizationId, [canonicalUuid(bare)], hidden)).length > 0;
}

/**
 * For a store method handed an id: throws `missing()`, the very error the method throws for an id
 * that names nothing, when the id names a row of a project hidden from `scope`. Call it where the
 * method finds out that an id names nothing (after the checks of its input that come first), so a
 * hidden row and a missing one end alike, and before the row is read, locked or changed.
 */
export async function refuseHidden(
  db: Pool | PoolClient, scope: string | { organizationId: string; hiddenCloudTargetIds?: readonly string[] }, id: string,
  missing: () => Error,
): Promise<void> {
  if (await isHiddenFrom(db, scope, id)) throw missing();
}
