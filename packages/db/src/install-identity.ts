import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import {
  INSTALL_CONFLICT_CODE, INSTALL_COPY_ANSWER_LABEL, INSTALL_TAKE_OVER_LABEL, InstallConflictError, installConflict,
  installConflictFromDatabaseError, installConflictWarning, isInstallId, LIVE_INSTALL_WINDOW_HOURS, OTHER_COPY_STOPPED_LABEL,
  RECORDS_COPY_REPLACE_LABEL, recordsCopyHoldText, shortInstallId,
  type InstallConflict, type InstallConflictKind, type InstallIdentitySummary, type InstallTakeOverCandidate,
  type OwnershipContext, type RecordsCopyHold,
} from '../../core/src/install-identity';
import {
  OverrideRequiredError, requireOverrides, splitConfirmOverrides, type OverridableWarning,
} from '../../core/src/overrides';
import { INSTALL_CONFLICT_OVERRIDE_SETTING } from './migrations/050-install-conflict-override';
import { hiddenTargetsOf } from './project-reach';

type Queryable = Pool | PoolClient;

export interface InstallIdentity {
  installId: string;
  createdAt: Date;
  /** Null when the fingerprint could not be read (copy detection off for this database). */
  dbFingerprint: string | null;
  previousInstallIds: { installId: string; reason: 'database_copied' | 'take_over'; until: string; fingerprint?: string | null }[];
  ownPreviousInstallIds: string[];
}

export interface EnsureInstallIdentityResult extends InstallIdentity {
  /** Set when this start found a copied or restored database and took a new install id. */
  rotatedFrom: string | null;
}

const identityColumns = `install_id::text AS "installId", created_at AS "createdAt", db_fingerprint AS "dbFingerprint",
  previous_install_ids AS "previousInstallIds", own_previous_install_ids::text[] AS "ownPreviousInstallIds"`;

/**
 * Identifies this physical database: the cluster's system identifier and this database's oid.
 * Neither survives pg_dump/restore or CREATE DATABASE … TEMPLATE; a file-level copy of the whole
 * data directory keeps both (and is not detected). Null when `pg_control_system()` is not callable
 * (some hosted Postgres): copy detection is then off and the install id never rotates.
 */
export async function liveDatabaseFingerprint(db: Queryable): Promise<string | null> {
  try {
    const { rows: [row] } = await db.query<{ fingerprint: string | null }>(`SELECT
      (SELECT system_identifier::text FROM pg_control_system()) || ':' ||
      (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS fingerprint`);
    return typeof row?.fingerprint === 'string' && /^\d+:\d+$/.test(row.fingerprint) ? row.fingerprint : null;
  } catch {
    return null;
  }
}

async function readIdentity(db: Queryable, lock = ''): Promise<InstallIdentity | null> {
  const { rows: [row] } = await db.query<InstallIdentity>(`SELECT ${identityColumns} FROM soldeck_install WHERE singleton ${lock}`);
  return row ?? null;
}

/**
 * Runs at every start, right after the migrations (web and worker may start together: the
 * advisory lock and the singleton row make this safe). Creates the install id once; records the
 * database fingerprint; and when a known fingerprint differs from the live one, this database is a
 * copy or restore of another install's: it takes a new install id and keeps the old one in its
 * history. Never rotates while either fingerprint is unknown.
 */
export async function ensureInstallIdentity(
  pool: Pool, readFingerprint: (db: Queryable) => Promise<string | null> = liveDatabaseFingerprint,
): Promise<EnsureInstallIdentityResult> {
  const live = await readFingerprint(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532147)');
    await client.query('INSERT INTO soldeck_install (install_id) VALUES (gen_random_uuid()) ON CONFLICT DO NOTHING');
    const stored = (await readIdentity(client, 'FOR UPDATE'))!;
    let result: EnsureInstallIdentityResult = { ...stored, rotatedFrom: null };
    if (live && stored.dbFingerprint === null) {
      await client.query(`UPDATE soldeck_install SET db_fingerprint = $1, updated_at = clock_timestamp() WHERE singleton`, [live]);
      result = { ...stored, dbFingerprint: live, rotatedFrom: null };
    } else if (live && stored.dbFingerprint !== null && stored.dbFingerprint !== live) {
      const entry = { installId: stored.installId, reason: 'database_copied', until: new Date().toISOString(),
        fingerprint: stored.dbFingerprint };
      await client.query(`UPDATE soldeck_install SET install_id = gen_random_uuid(), db_fingerprint = $1,
          previous_install_ids = previous_install_ids || jsonb_build_array($2::jsonb),
          own_previous_install_ids = '{}', updated_at = clock_timestamp()
        WHERE singleton`, [live, JSON.stringify(entry)]);
      const rotated = (await readIdentity(client))!;
      await client.query(`INSERT INTO audit_log (organization_id, actor, action, outcome, details)
        SELECT id, 'soldeck startup', 'install_id_rotated', 'succeeded', $1::jsonb FROM organizations`,
      [JSON.stringify({
        installId: rotated.installId, previousInstallId: stored.installId,
        reason: 'This database is a copy or restore of another Soldeck install\'s database (its Postgres fingerprint changed).',
      })]);
      result = { ...rotated, rotatedFrom: stored.installId };
    }
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function getInstallIdentity(db: Queryable): Promise<InstallIdentity> {
  const identity = await readIdentity(db);
  if (!identity) throw new Error('This database has no install id yet. Start Soldeck once so it applies its migrations.');
  return identity;
}

/** What classification and marker checks need: this install's id and its own earlier ids. */
export async function installOwnershipContext(db: Queryable): Promise<Pick<OwnershipContext, 'installId' | 'ownPreviousInstallIds'>> {
  const { installId, ownPreviousInstallIds } = await getInstallIdentity(db);
  return { installId, ownPreviousInstallIds };
}

/* ------------------------------------------------------------------------------------------------
 * Conflicts
 * --------------------------------------------------------------------------------------------- */

/* ------------------------------------------------------------------------------------------------
 * Records-copy holds: changes wait until the user decides (no "Are you sure?" lets work through)
 * --------------------------------------------------------------------------------------------- */

const HOLD_PROBLEM_CODES: Record<string, RecordsCopyHold['kind']> = {
  copy_newer_than_database: 'records_copy_newer',
  another_running_copy: 'another_running_copy',
};

interface HoldRow {
  environmentId: string; environmentName: string; cloudTargetId: string; projectId: string;
  problem: { code?: unknown; bucketGeneration?: unknown; bucketWrittenAt?: unknown; bucketInstanceId?: unknown;
    otherInstanceId?: unknown; seenAt?: unknown } | null;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

function holdOf(row: HoldRow): RecordsCopyHold | null {
  const kind = HOLD_PROBLEM_CODES[String(row.problem?.code ?? '')];
  if (!kind) return null;
  const other = kind === 'another_running_copy' ? text(row.problem?.otherInstanceId) : text(row.problem?.bucketInstanceId);
  return {
    kind, environmentId: row.environmentId, environmentName: row.environmentName, cloudTargetId: row.cloudTargetId, projectId: row.projectId,
    message: recordsCopyHoldText(kind, other ?? ''),
    ...(kind === 'records_copy_newer'
      ? { bucketGeneration: text(row.problem?.bucketGeneration), bucketWrittenAt: text(row.problem?.bucketWrittenAt) }
      : { otherInstanceId: other, seenAt: text(row.problem?.seenAt) }),
  };
}

/**
 * Environments whose records copy holds their changes (the writer found the copy in the bucket newer
 * than this database, or another running copy of this install), of this organisation. `environmentIds`
 * narrows to those; `hiddenCloudTargetIds` leaves out projects the account cannot reach.
 */
export async function recordsCopyHolds(
  db: Queryable, organizationId: string, options: { environmentIds?: readonly string[]; hiddenCloudTargetIds?: readonly string[] } = {},
): Promise<RecordsCopyHold[]> {
  const ids = options.environmentIds?.filter(isUuidLike).map(id => id.toLowerCase());
  if (ids && !ids.length) return [];
  const { rows } = await db.query<HoldRow>(`SELECT e.id::text AS "environmentId", e.name AS "environmentName",
      e.cloud_target_id::text AS "cloudTargetId", ct.project_id AS "projectId", r.problem
    FROM environment_records_copies r
    JOIN environments e ON (e.organization_id, e.id) = (r.organization_id, r.environment_id)
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE r.organization_id = $1 AND r.problem->>'code' = ANY ($2::text[])
      AND ($3::uuid[] IS NULL OR e.id = ANY ($3::uuid[])) AND NOT (e.cloud_target_id = ANY ($4::uuid[]))
    ORDER BY ct.project_id, e.name, e.id`,
  [organizationId, Object.keys(HOLD_PROBLEM_CODES), ids ?? null, [...options.hiddenCloudTargetIds ?? []]]);
  return rows.flatMap(row => holdOf(row) ?? []);
}

function holdConflict(hold: RecordsCopyHold): InstallConflict {
  return installConflict(hold.kind, (hold.kind === 'another_running_copy' ? hold.otherInstanceId : null) ?? '');
}

/** Refuses (409, never as a warning to confirm) when one of these environments is held by its records copy. */
export async function assertNoRecordsCopyHold(db: Queryable, organizationId: string, environmentIds: readonly string[]): Promise<void> {
  const [hold] = await recordsCopyHolds(db, organizationId, { environmentIds });
  if (hold) throw new InstallConflictError(holdConflict(hold));
}

/** Why this environment may not be changed from this install, or null. */
export async function environmentInstallConflict(
  db: Queryable, organizationId: string, environmentId: string,
): Promise<InstallConflict | null> {
  const [hold] = await recordsCopyHolds(db, organizationId, { environmentIds: [environmentId] });
  if (hold) return holdConflict(hold);
  const { rows: [row] } = await db.query<{ kind: InstallConflictKind; otherInstallId: string }>(
    `SELECT kind, other_install_id AS "otherInstallId" FROM soldeck_environment_install_conflict($1::uuid, $2::uuid)`,
    [organizationId, environmentId]);
  return row ? installConflict(row.kind, row.otherInstallId) : null;
}

/** Conflicts for several environments at once (missing ones are not in conflict). A records-copy hold comes first. */
export async function environmentInstallConflicts(
  db: Queryable, organizationId: string, environmentIds: readonly string[],
): Promise<Map<string, InstallConflict>> {
  const result = new Map<string, InstallConflict>();
  if (!environmentIds.length) return result;
  for (const hold of await recordsCopyHolds(db, organizationId, { environmentIds })) result.set(hold.environmentId, holdConflict(hold));
  const { rows } = await db.query<{ environmentId: string; kind: InstallConflictKind; otherInstallId: string }>(
    `SELECT ids.id::text AS "environmentId", c.kind, c.other_install_id AS "otherInstallId"
     FROM unnest($2::uuid[]) AS ids(id)
     CROSS JOIN LATERAL soldeck_environment_install_conflict($1::uuid, ids.id) c`,
    [organizationId, [...new Set(environmentIds)]]);
  for (const row of rows) if (!result.has(row.environmentId)) result.set(row.environmentId, installConflict(row.kind, row.otherInstallId));
  return result;
}

/**
 * Lets this transaction insert rows for these environments although they are in conflict: sets
 * `soldeck.install_conflict_override` (transaction-local, so it ends with the transaction), which the
 * guard trigger honours (migration 050) and records as `confirmed_overrides = {copied_database}` on
 * the new row (migration 051). Call only after the user accepted the `copied_database` warning, on
 * the client of the transaction that inserts. Outside a transaction it has no effect.
 */
export async function allowInstallConflictInTransaction(db: Queryable, environmentIds: readonly string[]): Promise<void> {
  if (!environmentIds.length) return;
  await db.query(`SELECT set_config($1, concat_ws(',', NULLIF(current_setting($1, true), ''), $2::text), true)`,
    [INSTALL_CONFLICT_OVERRIDE_SETTING, environmentIds.map(id => id.toLowerCase()).join(',')]);
}

/**
 * The copied-database warning for these environments, for a request that collects several warnings
 * and asks once: `warning` is null when none is in conflict; call `allow()` after `requireOverrides`
 * accepted it, inside the transaction that starts the work.
 */
export async function copiedDatabaseCheck(
  db: Queryable, organizationId: string, environmentIds: readonly (string | null | undefined)[],
): Promise<{ warning: OverridableWarning | null; conflict: InstallConflict | null; allow: () => Promise<void> }> {
  const ids = environmentIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
  // A records-copy hold is no warning: nothing proceeds until the user decides.
  await assertNoRecordsCopyHold(db, organizationId, ids);
  const conflicts = await environmentInstallConflicts(db, organizationId, ids);
  const [first] = conflicts.values();
  return {
    warning: first ? installConflictWarning(first) : null,
    conflict: first ?? null,
    allow: () => allowInstallConflictInTransaction(db, [...conflicts.keys()]),
  };
}

/**
 * The copied-database gate of every request that starts work on environments (round 17).
 * `confirmed` is the request's accepted warning codes:
 * - no conflict: returns [];
 * - a conflict the user confirmed (`copied_database`): lets this transaction proceed (see
 *   `allowInstallConflictInTransaction`) and returns the accepted warning (record it);
 * - otherwise: throws `OverrideRequiredError` (HTTP 409 `confirmation_required`).
 */
export async function assertEnvironmentsNotInConflict(
  db: Queryable, organizationId: string, environmentIds: readonly (string | null | undefined)[],
  confirmed: ReadonlySet<string>,
): Promise<OverridableWarning[]> {
  const check = await copiedDatabaseCheck(db, organizationId, environmentIds);
  try {
    const accepted = requireOverrides(confirmed, [check.warning]);
    if (check.warning) await check.allow();
    return accepted;
  } catch (error) {
    if (error instanceof OverrideRequiredError) Object.defineProperty(error, 'installConflict', { value: check.conflict, enumerable: false });
    throw error;
  }
}

export async function assertEnvironmentNotInConflict(
  db: Queryable, organizationId: string, environmentId: string | null | undefined, confirmed: ReadonlySet<string>,
): Promise<OverridableWarning[]> {
  return assertEnvironmentsNotInConflict(db, organizationId, [environmentId], confirmed);
}

/**
 * The worker's re-check of admitted work: the environment's conflict, unless the work was started
 * after the user accepted the `copied_database` warning (`confirmedOverrides` of its record).
 */
export async function unconfirmedInstallConflict(
  db: Queryable, organizationId: string, environmentId: string, confirmedOverrides: readonly string[] | null | undefined,
): Promise<InstallConflict | null> {
  // A records-copy hold stops admitted work too: the user's earlier "Are you sure?" did not know of it.
  const [hold] = await recordsCopyHolds(db, organizationId, { environmentIds: [environmentId] });
  if (hold) return holdConflict(hold);
  if (confirmedOverrides?.includes('copied_database')) return null;
  return environmentInstallConflict(db, organizationId, environmentId);
}

/**
 * The refusal for work nobody can be asked about (the worker, automatic deploys): `error` carries
 * the conflict sentence's code `install_conflict` and the conflict, for the route mappers and the UI.
 */
export function installConflictAs<E extends Error>(conflict: InstallConflict, error: E): E {
  if (!('code' in error) || (error as { code?: unknown }).code === undefined) {
    Object.defineProperty(error, 'code', { value: INSTALL_CONFLICT_CODE, enumerable: true });
  }
  Object.defineProperty(error, 'installConflict', { value: conflict, enumerable: false });
  return error;
}

/** Turns the guard trigger's error into the same refusal the explicit checks throw; other errors pass through. */
export function translateInstallConflict(error: unknown): unknown {
  return installConflictFromDatabaseError(error) ?? error;
}

/**
 * When the evidence of a conflict last showed the other install running, by Google's time
 * (`evidence.seenRunningAt`, see `LIVE_INSTALL_WINDOW_HOURS`); NULL when the evidence has none.
 * `last_detected_at` is when Soldeck looked, not when the other install ran, so it never counts.
 */
const SEEN_RUNNING_AT = (alias: string) => `(CASE WHEN ${alias}.evidence->>'seenRunningAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
  THEN (${alias}.evidence->>'seenRunningAt')::timestamptz END)`;

/** An ISO time from Google (an object's update time, a heartbeat, a creation time), or null. */
function isoTime(value: string | null | undefined): string | null {
  const at = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/**
 * Records GCP evidence that another install has this environment (its state marker, or a
 * resource's labels). Idempotent. Never records this install's own ids.
 *
 * `seenRunningAt`: when Google's own times showed that install running (a marker heartbeat or update
 * time, a lock object, a labelled resource it created); only this makes it count as live for the
 * take-over (`LIVE_INSTALL_WINDOW_HOURS`). The newest such time is kept; a later sighting without
 * one does not erase it.
 */
export async function recordInstallConflict(db: Queryable, input: {
  /** Omitted: the environment's own organization. */
  organizationId?: string; environmentId: string; kind: Exclude<InstallConflictKind, 'copied_database'>;
  otherInstallId: string; evidence?: Record<string, unknown>; seenRunningAt?: string | null;
}): Promise<boolean> {
  const other = input.otherInstallId.trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,63}$/.test(other) || !isUuidLike(input.environmentId)) return false;
  const seen = isoTime(input.seenRunningAt);
  const { seenRunningAt: _ignored, ...rest } = input.evidence ?? {};
  const evidence = { ...rest, ...(seen ? { seenRunningAt: seen } : {}) };
  const { rowCount } = await db.query(`INSERT INTO environment_install_conflicts AS c
      (organization_id, environment_id, kind, other_install_id, evidence)
    SELECT e.organization_id, e.id, $3, $4, $5::jsonb FROM environments e, soldeck_install me
    WHERE ($1::uuid IS NULL OR e.organization_id = $1) AND e.id = $2::uuid AND me.singleton
      AND $4 <> me.install_id::text AND NOT ($4 = ANY (me.own_previous_install_ids::text[]))
    ON CONFLICT (organization_id, environment_id, kind, other_install_id)
    DO UPDATE SET last_detected_at = clock_timestamp(), evidence = EXCLUDED.evidence ||
      CASE WHEN ${SEEN_RUNNING_AT('c')} IS NOT NULL
             AND (${SEEN_RUNNING_AT('EXCLUDED')} IS NULL OR ${SEEN_RUNNING_AT('c')} > ${SEEN_RUNNING_AT('EXCLUDED')})
           THEN jsonb_build_object('seenRunningAt', c.evidence->'seenRunningAt') ELSE '{}'::jsonb END`,
  [input.organizationId ?? null, input.environmentId, input.kind, other, JSON.stringify(evidence)]);
  return Boolean(rowCount);
}

/* ------------------------------------------------------------------------------------------------
 * Summary and take-over
 * --------------------------------------------------------------------------------------------- */

/** Environments created under another install id (the copied-database case), grouped by that id, most environments first. */
async function takeOverCandidates(
  db: Queryable, organizationId: string, own: readonly string[], hiddenCloudTargetIds: readonly string[] = [],
): Promise<InstallTakeOverCandidate[]> {
  const { rows } = await db.query<{
    installId: string; environmentId: string; environmentName: string; cloudTargetId: string; projectId: string;
  }>(`SELECT e.install_id::text AS "installId", e.id::text AS "environmentId", e.name AS "environmentName",
      e.cloud_target_id::text AS "cloudTargetId", ct.project_id AS "projectId"
    FROM environments e
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE e.organization_id = $1 AND e.install_id IS NOT NULL AND NOT (e.install_id::text = ANY ($2::text[]))
      AND NOT (e.cloud_target_id = ANY ($3::uuid[]))
    ORDER BY ct.project_id, e.name, e.id`, [organizationId, [...own], [...hiddenCloudTargetIds]]);
  const byId = new Map<string, InstallTakeOverCandidate>();
  for (const { installId, ...environment } of rows) {
    const candidate = byId.get(installId) ?? { installId, shortId: shortInstallId(installId), environmentCount: 0, environments: [] };
    candidate.environments.push(environment);
    candidate.environmentCount = candidate.environments.length;
    byId.set(installId, candidate);
  }
  return [...byId.values()].sort((a, b) => b.environmentCount - a.environmentCount || a.installId.localeCompare(b.installId));
}

/**
 * Recent evidence that another install still runs one of these environments: Google's times showed
 * it running within `LIVE_INSTALL_WINDOW_HOURS` (`seenRunningAt`, recorded by
 * `recordInstallConflict`). A label alone, however often a sync sees it, is not such evidence.
 * Null when there is none.
 */
async function liveInstallEvidence(
  db: Queryable, organizationId: string, candidateIds: readonly string[], own: readonly string[],
  hiddenCloudTargetIds: readonly string[] = [],
): Promise<InstallIdentitySummary['liveInstall']> {
  if (!candidateIds.length) return null;
  const { rows: [row] } = await db.query<{ lastSeenAt: Date | null; environmentCount: number }>(`SELECT
      max(${SEEN_RUNNING_AT('c')}) AS "lastSeenAt", count(DISTINCT c.environment_id)::int AS "environmentCount"
    FROM environment_install_conflicts c
    JOIN environments e ON (e.organization_id, e.id) = (c.organization_id, c.environment_id)
    WHERE c.organization_id = $1 AND e.install_id::text = ANY ($2::text[])
      AND NOT (c.other_install_id = ANY ($3::text[]))
      AND NOT (e.cloud_target_id = ANY ($4::uuid[]))
      AND ${SEEN_RUNNING_AT('c')} > clock_timestamp() - make_interval(hours => $5::int)`,
  [organizationId, [...candidateIds], [...own], [...hiddenCloudTargetIds], LIVE_INSTALL_WINDOW_HOURS]);
  if (!row?.lastSeenAt || !row.environmentCount) return null;
  return { lastSeenAt: row.lastSeenAt.toISOString(), environmentCount: row.environmentCount, windowHours: LIVE_INSTALL_WINDOW_HOURS };
}

/** Audit actions that record the user's answer to "Is this install replacing the original?". */
export const INSTALL_COPY_ANSWER_ACTIONS = ['install_copy_confirmed', 'install_copy_answer_cleared'] as const;

const INSTALL_COPY_REPLAY_ACTIONS = [
  ...INSTALL_COPY_ANSWER_ACTIONS,
  'install_take_over',
  'install_id_rotated',
] as const;

/**
 * One-way token identifying one (install id, environment) pair in a copy-answer audit entry, so
 * answering for reachable environments never answers for hidden environments and never writes
 * environment or project identifiers into an organisation-wide audit row.
 */
function copyScopeToken(installId: string, environmentId: string): string {
  return createHash('sha256').update(`${installId}:${environmentId}`).digest('hex').slice(0, 24);
}

interface CopyAnswerReplay {
  coveredTokens: Map<string, { actor: string; answeredAt: string; order: number }>;
  legacyInstallIds: Map<string, { actor: string; answeredAt: string; order: number }>;
  clearedTokens: Set<string>;
}

/**
 * Replays copy-answer, take-over and database-rotation entries in commit order. A take-over ends
 * earlier copy answers for the taken install ids (so a later copy of the database asks again), and
 * a database rotation clears every earlier copy answer.
 */
async function replayCopyAnswers(
  db: Queryable, organizationId: string, tokensByInstallId: ReadonlyMap<string, readonly string[]>,
): Promise<CopyAnswerReplay> {
  const { rows } = await db.query<{
    action: string; actor: string; occurredAt: Date;
    details: { installId?: unknown; installIds?: unknown; environmentScope?: unknown };
  }>(
    `SELECT action, actor, occurred_at AS "occurredAt", details FROM audit_log
     WHERE organization_id = $1 AND action = ANY ($2::text[])
     ORDER BY occurred_at ASC, id ASC`,
    [organizationId, [...INSTALL_COPY_REPLAY_ACTIONS]],
  );
  type RecordEntry = { actor: string; answeredAt: string; order: number };
  const coveredTokens = new Map<string, RecordEntry>();
  const legacyInstallIds = new Map<string, RecordEntry>();
  const clearedTokens = new Set<string>();

  rows.forEach((row, order) => {
    if (row.action === 'install_id_rotated') {
      coveredTokens.clear();
      legacyInstallIds.clear();
      clearedTokens.clear();
      return;
    }
    if (row.action === 'install_take_over') {
      const takenIds = new Set<string>();
      if (typeof row.details?.installId === 'string') takenIds.add(row.details.installId);
      if (Array.isArray(row.details?.installIds)) {
        for (const id of row.details.installIds) if (typeof id === 'string') takenIds.add(id);
      }
      for (const id of takenIds) {
        legacyInstallIds.delete(id);
        for (const token of tokensByInstallId.get(id) ?? []) {
          coveredTokens.delete(token);
          clearedTokens.add(token);
        }
      }
      return;
    }
    const scope = Array.isArray(row.details?.environmentScope)
      ? row.details.environmentScope.filter((token): token is string => typeof token === 'string')
      : null;
    if (row.action === 'install_copy_confirmed') {
      const entry: RecordEntry = { actor: row.actor, answeredAt: row.occurredAt.toISOString(), order };
      if (scope !== null) {
        for (const token of scope) {
          coveredTokens.set(token, entry);
          clearedTokens.delete(token);
        }
      } else {
        const installIds = Array.isArray(row.details?.installIds)
          ? row.details.installIds.filter((id): id is string => typeof id === 'string') : [];
        for (const id of installIds) legacyInstallIds.set(id, entry);
        clearedTokens.clear();
      }
    } else if (row.action === 'install_copy_answer_cleared') {
      if (scope !== null) {
        for (const token of scope) {
          coveredTokens.delete(token);
          clearedTokens.add(token);
        }
      } else {
        coveredTokens.clear();
        legacyInstallIds.clear();
        clearedTokens.clear();
      }
    }
  });

  return { coveredTokens, legacyInstallIds, clearedTokens };
}

function buildTokensByInstallId(pairs: ReadonlyArray<{ installId: string; environmentId: string }>): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const pair of pairs) {
    const list = map.get(pair.installId) ?? [];
    list.push(copyScopeToken(pair.installId, pair.environmentId));
    map.set(pair.installId, list);
  }
  return map;
}

function copyAnswerMatch(replay: CopyAnswerReplay, installId: string, environmentId: string) {
  const token = copyScopeToken(installId, environmentId);
  return replay.coveredTokens.get(token) ?? (!replay.clearedTokens.has(token) ? replay.legacyInstallIds.get(installId) : undefined);
}

/**
 * Resolves whether every visible candidate environment is covered by a recorded "No, this is a
 * copy" answer that has not been cleared, taken over or rotated since. Answers written before
 * environment-scoped tokens existed fall back to matching `installIds`.
 */
async function activeCopyAnswer(
  db: Queryable, organizationId: string, candidates: readonly InstallTakeOverCandidate[],
): Promise<{ answeredAt: string; actor: string } | null> {
  if (!candidates.length) return null;
  const pairs = candidates.flatMap(candidate =>
    candidate.environments.map(environment => ({ installId: candidate.installId, environmentId: environment.environmentId })));
  const replay = await replayCopyAnswers(db, organizationId, buildTokensByInstallId(pairs));

  let latest: { actor: string; answeredAt: string; order: number } | null = null;
  for (const pair of pairs) {
    const match = copyAnswerMatch(replay, pair.installId, pair.environmentId);
    if (!match) return null;
    if (!latest || match.order > latest.order) latest = match;
  }
  return latest ? { answeredAt: latest.answeredAt, actor: latest.actor } : null;
}

/** The Activity action that records that an account closed its take-over notice. */
export const INSTALL_TAKE_OVER_NOTICE_CLOSED_ACTION = 'install_take_over_notice_closed';
const INSTALL_TAKE_OVER_NOTICE_CLOSED_LABEL = 'Take-over notice closed';

/**
 * Notice shown to an account when a take-over covered Environments in projects it can reach while
 * those projects were out of reach of the account that acted. It is per account and kept on the
 * server: it is shown until this account closes it (recorded in Activity), or until a later
 * take-over or a new install id replaces it.
 */
export interface RecentInstallTakeOverNotice {
  /** Names the take-over. Sent back to close the notice. */
  event: string;
  actor: string;
  occurredAt: string;
  installId: string;
  shortId: string;
  /** True when the take-over ended a "No, this is a copy" answer in any project this account reaches. */
  overrodeCopyAnswer: boolean;
}

export type ScopedInstallIdentitySummary = InstallIdentitySummary & {
  recentTakeOver?: RecentInstallTakeOverNotice | null;
};

/**
 * The newest take-over that covered, while they were out of reach of the account that acted,
 * Environments in projects `account` can reach, and that `account` has not closed the notice of.
 * It is read over ALL of that take-over's entries this account may see (one per project).
 *
 * Each take-over is judged by itself, so a later one about other projects (one this account cannot
 * even see) takes nothing away: the notice stays until this account closes it. A project's part of
 * a take-over stops counting only when the same project was taken over again later; that later
 * take-over then speaks for the project, with a notice of its own where one is due. (A later entry
 * that names no project, written by an earlier version, may have covered any of them, so it ends
 * them all and is itself never read as a notice.) Null when
 * `account` did it itself, when the taken id is no longer this install's, or when the install id
 * changed since.
 */
async function recentHiddenTakeOver(
  db: Queryable, organizationId: string, own: readonly string[], hiddenCloudTargetIds: readonly string[], account: string | null,
): Promise<(RecentInstallTakeOverNotice & { cloudTargetId: string }) | null> {
  const reader = account?.trim().toLowerCase();
  if (!reader) return null;
  const { rows: [row] } = await db.query<{
    event: string; actor: string; occurredAt: Date; installId: string; overrodeCopyAnswer: boolean; cloudTargetId: string;
  }>(
    `WITH last_rotation AS (
       SELECT max(id) AS id FROM audit_log
       WHERE organization_id = $1 AND action = 'install_id_rotated'
     ), events AS (
       SELECT COALESCE(al.details->>'installEvent', al.id::text) AS event, max(al.id) AS newest,
              min(al.actor) AS actor, max(al.occurred_at) AS "occurredAt",
              min(al.details->>'installId') AS "installId",
              bool_or(COALESCE(al.details->>'overrodeCopyAnswer', '') = 'true') AS "overrodeCopyAnswer",
              min(al.cloud_target_id::text) AS "cloudTargetId"
       FROM audit_log al, last_rotation lr
       WHERE al.organization_id = $1
         AND al.action = 'install_take_over'
         AND (lr.id IS NULL OR al.id > lr.id)
         AND al.cloud_target_id IS NOT NULL
         AND NOT (al.cloud_target_id = ANY ($2::uuid[]))
         AND COALESCE(al.details->>'coveredWhileHiddenFromActor', '') = 'true'
         AND al.details->>'installId' = ANY ($3::text[])
         AND lower(btrim(al.actor)) <> $4
         AND NOT EXISTS (SELECT 1 FROM audit_log later
           WHERE later.organization_id = $1 AND later.action = 'install_take_over'
             AND (later.cloud_target_id = al.cloud_target_id OR later.cloud_target_id IS NULL) AND later.id > al.id
             AND COALESCE(later.details->>'installEvent', later.id::text) <> COALESCE(al.details->>'installEvent', al.id::text))
       GROUP BY 1
     )
     SELECT e.event, e.actor, e."occurredAt", e."installId", e."overrodeCopyAnswer", e."cloudTargetId"
     FROM events e
     WHERE NOT EXISTS (SELECT 1 FROM audit_log closed
       WHERE closed.organization_id = $1 AND closed.action = '${INSTALL_TAKE_OVER_NOTICE_CLOSED_ACTION}'
         AND lower(btrim(closed.actor)) = $4 AND closed.details->>'installEvent' = e.event)
     ORDER BY e.newest DESC LIMIT 1`,
    [organizationId, [...hiddenCloudTargetIds], [...own], reader],
  );
  if (!row) return null;
  return {
    event: row.event,
    actor: row.actor,
    occurredAt: row.occurredAt.toISOString(),
    installId: row.installId,
    shortId: shortInstallId(row.installId),
    overrodeCopyAnswer: row.overrodeCopyAnswer,
    cloudTargetId: row.cloudTargetId,
  };
}

/**
 * `hiddenCloudTargetIds`: projects the signed-in account cannot reach; their conflicts are left out.
 * `account`: the signed-in account, for its take-over notice (none without it: the worker, a script).
 */
export async function installIdentitySummary(
  db: Queryable, organizationId: string, hiddenCloudTargetIds: readonly string[] = [], account: string | null = null,
): Promise<ScopedInstallIdentitySummary> {
  const identity = await getInstallIdentity(db);
  const { rows } = await db.query<{
    environmentId: string; environmentName: string; cloudTargetId: string; projectId: string;
    kind: InstallConflictKind; otherInstallId: string;
  }>(`SELECT e.id::text AS "environmentId", e.name AS "environmentName", e.cloud_target_id::text AS "cloudTargetId",
      ct.project_id AS "projectId", c.kind, c.other_install_id AS "otherInstallId"
    FROM environments e
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    CROSS JOIN LATERAL soldeck_environment_install_conflict(e.organization_id, e.id) c
    WHERE e.organization_id = $1 AND NOT (e.cloud_target_id = ANY($2::uuid[]))
    ORDER BY ct.project_id, e.name, e.id`, [organizationId, [...hiddenCloudTargetIds]]);
  const own = [identity.installId, ...identity.ownPreviousInstallIds];
  const candidates = await takeOverCandidates(db, organizationId, own, hiddenCloudTargetIds);
  const liveInstall = await liveInstallEvidence(db, organizationId, candidates.map(c => c.installId), own, hiddenCloudTargetIds);
  const copyAnswer = await activeCopyAnswer(db, organizationId, candidates);
  const holds = await recordsCopyHolds(db, organizationId, { hiddenCloudTargetIds });
  const askTakeOver = candidates.length > 0 && copyAnswer === null;
  // While the question is open it comes first; the notice follows once it is answered.
  const notice = askTakeOver ? null : await recentHiddenTakeOver(db, organizationId, own, hiddenCloudTargetIds, account);
  const recentTakeOver = notice && {
    event: notice.event, actor: notice.actor, occurredAt: notice.occurredAt, installId: notice.installId,
    shortId: notice.shortId, overrodeCopyAnswer: notice.overrodeCopyAnswer,
  };
  return {
    installId: identity.installId,
    shortId: shortInstallId(identity.installId),
    createdAt: identity.createdAt.toISOString(),
    fingerprintKnown: identity.dbFingerprint !== null,
    history: identity.previousInstallIds.map(({ installId, reason, until }) => ({ installId, reason, until })),
    conflicts: rows.map(row => ({ ...installConflict(row.kind, row.otherInstallId),
      environmentId: row.environmentId, environmentName: row.environmentName,
      cloudTargetId: row.cloudTargetId, projectId: row.projectId })),
    takeOverCandidates: candidates,
    liveInstall,
    recordsCopyHolds: holds,
    copyAnswer,
    askTakeOver,
    ...(recentTakeOver ? { recentTakeOver } : {}),
  };
}

export class InstallTakeOverError extends Error {
  constructor(message: string, readonly status = 400, readonly code: 'install_take_over_refused' = 'install_take_over_refused') {
    super(message);
    this.name = 'InstallTakeOverError';
  }
}

/** The `copied_database` warning for a one-click take-over while another install was seen recently. */
export function liveInstallWarning(live: NonNullable<InstallIdentitySummary['liveInstall']>): string {
  const environments = live.environmentCount === 1 ? 'one of these environments' : `${live.environmentCount} of these environments`;
  return `Another Soldeck install was seen running on ${environments} at ${live.lastSeenAt} (within the last ${live.windowHours} hours), so it may still be running. ` +
    'If it is, both installs may change the same resources. Continue only if it has stopped for good.';
}

/** The same warning when the other install was seen only on Environments the account cannot be told about. */
export const LIVE_INSTALL_ELSEWHERE_WARNING =
  `Another Soldeck install was seen running with this previous install id in the last ${LIVE_INSTALL_WINDOW_HOURS} hours, ` +
  "so it may still be running, and taking it over also covers environments in projects this account cannot reach " +
  "(ending any 'No, this is a copy' answer recorded for them). " +
  'If the original install is still running, both installs may change the same resources. Continue only if it has stopped for good.';

/** Warning when a take-over covers Environments in projects the acting account cannot reach. */
export const HIDDEN_ENVIRONMENTS_TAKE_OVER_WARNING =
  'Taking over this previous install id also covers environments in projects this account cannot reach, ' +
  "and ends any 'No, this is a copy' answer recorded for them. " +
  'Continue only if the original install has stopped for good.';

const HIDDEN_ENVIRONMENTS_TAKE_OVER_NOTE =
  "This also covers environments in projects this account cannot reach, and ends any 'No, this is a copy' answer recorded for them.";

/**
 * How to take over:
 * - `{ all: true, expectedInstallIds? }`: the one-click answer "Yes, this install replaces the
 *   original". Takes over every previous install id at once. While another install was seen
 *   recently on one of those environments it asks first (warning `copied_database`, HTTP 409
 *   `confirmation_required`; `confirmOverrides: ["copied_database"]` proceeds). `expectedInstallIds`,
 *   when given, must be exactly the candidates the user was shown.
 * - a string, or `{ previousInstallId }`: the typed confirmation, for one previous install id, in
 *   full or by the 8-character short form shown on screen. Allowed even when another install was
 *   seen recently: typing the id is the explicit confirmation.
 */
export type InstallTakeOverRequest =
  | string
  | { all: true; expectedInstallIds?: readonly string[] }
  | { previousInstallId: string };

function parseTakeOverRequest(input: unknown):
  { mode: 'all'; expected: string[] | null } | { mode: 'typed'; typed: string } {
  if (typeof input === 'string') return { mode: 'typed', typed: input.trim().toLowerCase() };
  const body = (input && typeof input === 'object' ? input : {}) as { all?: unknown; expectedInstallIds?: unknown; previousInstallId?: unknown };
  if (body.all === true) {
    const expected = Array.isArray(body.expectedInstallIds)
      ? body.expectedInstallIds.filter((id): id is string => typeof id === 'string').map(id => id.trim().toLowerCase())
      : null;
    return { mode: 'all', expected };
  }
  return { mode: 'typed', typed: typeof body.previousInstallId === 'string' ? body.previousInstallId.trim().toLowerCase() : '' };
}

function takeOverWarning(
  mode: 'all' | 'typed',
  liveVisible: InstallIdentitySummary['liveInstall'],
  hasHiddenLive: boolean,
  hasHiddenEnvs: boolean,
): string | null {
  if (mode === 'all') {
    if (liveVisible) {
      return hasHiddenEnvs ? `${liveInstallWarning(liveVisible)} ${HIDDEN_ENVIRONMENTS_TAKE_OVER_NOTE}` : liveInstallWarning(liveVisible);
    }
    if (hasHiddenLive) return LIVE_INSTALL_ELSEWHERE_WARNING;
    if (hasHiddenEnvs) return HIDDEN_ENVIRONMENTS_TAKE_OVER_WARNING;
    return null;
  }
  // Typed mode: typing the id confirms visible live evidence shown on screen, but does not confirm
  // live evidence or environments out of reach that the caller was never shown.
  if (!liveVisible && hasHiddenLive) return LIVE_INSTALL_ELSEWHERE_WARNING;
  if (hasHiddenEnvs) return HIDDEN_ENVIRONMENTS_TAKE_OVER_WARNING;
  return null;
}

/**
 * "This install replaces the original" (database only, no GCP calls). For a restored
 * backup that really replaces a stopped original: this install takes back the original's install
 * id, so the environments created under it are this install's again. The id it gives up stays its
 * own (environments and resources made since keep working) and is kept in the history. When several
 * previous ids are taken over at once, the one most recently copied from becomes the install id and
 * the others count as this install's own earlier ids.
 *
 * A take-over is a statement about this install, not about a project: the install id is what the
 * marker in each Environment's state bucket and the labels on its resources name, so it cannot be
 * taken over for some Environments of an id and not for others. What the account's reach decides
 * (`actor.hiddenCloudTargetIds`) is which ids it may take over and what it is told: only an id that
 * has an Environment in a project the account can reach, and the answer and each project's Activity
 * entry count and name only that project's Environments. An id whose Environments are all out of
 * reach is not offered and cannot be taken over (409, as if there were none). When a taken id also
 * has Environments in projects out of reach, Soldeck always asks first without naming or counting
 * them, and records a separate Activity entry per project so accounts that reach those projects see
 * what happened and accounts that reach neither see nothing.
 */
export async function takeOverInstall(pool: Pool, actor: ActorContext, raw: InstallTakeOverRequest | unknown) {
  const { body: input, confirmed } = splitConfirmOverrides(raw);
  const request = parseTakeOverRequest(input);
  if (request.mode === 'typed' && !request.typed) throw new InstallTakeOverError('Type the previous install id shown on screen to confirm.');
  const hidden = hiddenTargetsOf(actor);
  const hiddenSet = new Set(hidden);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532147)');
    const identity = (await readIdentity(client, 'FOR UPDATE'))!;
    const own = [identity.installId, ...identity.ownPreviousInstallIds];
    const candidates = await takeOverCandidates(client, actor.organizationId, own, hidden);
    if (!candidates.length) {
      throw new InstallTakeOverError('No environment here came from another install\'s database, so there is nothing to take over.', 409);
    }
    const candidateIds = candidates.map(candidate => candidate.installId);
    let taken: string[];
    if (request.mode === 'all') {
      if (request.expected && (request.expected.length !== candidateIds.length || !candidateIds.every(id => request.expected!.includes(id)))) {
        throw new InstallTakeOverError('The environments to take over changed since this page loaded. Reload the page and check again.', 409);
      }
      taken = candidateIds;
    } else {
      const matches = candidateIds.filter(id => id === request.typed || (request.typed.length === 8 && shortInstallId(id) === request.typed));
      if (matches.length !== 1) {
        throw new InstallTakeOverError('That is not the previous install id shown on screen. Type it exactly to confirm.');
      }
      taken = matches;
    }
    if (!taken.every(isInstallId)) throw new InstallTakeOverError('That previous install id is not valid.', 409);

    const liveVisible = await liveInstallEvidence(client, actor.organizationId, taken, own, hidden);
    const { rows: coveredEnvironments } = await client.query<{
      cloudTargetId: string; environmentId: string; installId: string;
    }>(
      `SELECT e.cloud_target_id::text AS "cloudTargetId", e.id::text AS "environmentId", e.install_id::text AS "installId"
       FROM environments e
       WHERE e.organization_id = $1 AND e.install_id::text = ANY ($2::text[])
       ORDER BY e.cloud_target_id, e.id`,
      [actor.organizationId, taken],
    );
    const hasHiddenEnvs = hidden.length > 0 && coveredEnvironments.some(row => hiddenSet.has(row.cloudTargetId));
    let hasHiddenLive = false;
    if (hasHiddenEnvs) {
      const { rowCount } = await client.query(
        `SELECT 1 FROM environment_install_conflicts c
         JOIN environments e ON (e.organization_id, e.id) = (c.organization_id, c.environment_id)
         WHERE c.organization_id = $1 AND e.install_id::text = ANY ($2::text[])
           AND NOT (c.other_install_id = ANY ($3::text[]))
           AND e.cloud_target_id = ANY ($4::uuid[])
           AND ${SEEN_RUNNING_AT('c')} > clock_timestamp() - make_interval(hours => $5::int)
         LIMIT 1`,
        [actor.organizationId, taken, own, hidden, LIVE_INSTALL_WINDOW_HOURS],
      );
      hasHiddenLive = Boolean(rowCount);
    }

    let overridden = false;
    const warning = takeOverWarning(request.mode, liveVisible, hasHiddenLive, hasHiddenEnvs);
    if (warning) {
      requireOverrides(confirmed, [{ code: 'copied_database', message: warning }]);
      overridden = true;
    }

    const replay = await replayCopyAnswers(client, actor.organizationId, buildTokensByInstallId(coveredEnvironments));
    // When another install was last seen, per project: each project's entry says only its own.
    const { rows: seenRows } = await client.query<{ cloudTargetId: string; lastSeenAt: Date }>(
      `SELECT e.cloud_target_id::text AS "cloudTargetId", max(${SEEN_RUNNING_AT('c')}) AS "lastSeenAt"
       FROM environment_install_conflicts c
       JOIN environments e ON (e.organization_id, e.id) = (c.organization_id, c.environment_id)
       WHERE c.organization_id = $1 AND e.install_id::text = ANY ($2::text[])
         AND NOT (c.other_install_id = ANY ($3::text[]))
         AND ${SEEN_RUNNING_AT('c')} > clock_timestamp() - make_interval(hours => $4::int)
       GROUP BY e.cloud_target_id`,
      [actor.organizationId, taken, own, LIVE_INSTALL_WINDOW_HOURS],
    );
    const seenByProject = new Map(seenRows.map(row => [row.cloudTargetId, row.lastSeenAt.toISOString()]));
    // The id this database was most recently copied from becomes the install id again.
    const copiedFrom = [...identity.previousInstallIds].reverse()
      .find(entry => entry.reason === 'database_copied' && taken.includes(entry.installId))?.installId;
    const target = copiedFrom ?? taken[0];
    const alsoOwn = taken.filter(id => id !== target);
    const entry = { installId: identity.installId, reason: 'take_over', until: new Date().toISOString(), replacedBy: target,
      ...(alsoOwn.length ? { alsoTakenOver: alsoOwn } : {}) };
    await client.query(`UPDATE soldeck_install SET install_id = $1::uuid,
        own_previous_install_ids = own_previous_install_ids || install_id || $3::uuid[],
        previous_install_ids = previous_install_ids || jsonb_build_array($2::jsonb), updated_at = clock_timestamp()
      WHERE singleton`, [target, JSON.stringify(entry), alsoOwn]);

    // Write one Activity entry per covered project so an account that reaches neither sees nothing
    // and an account that reaches a project hidden from the caller sees only its own project's entry.
    const byProject = new Map<string, Array<{ environmentId: string; installId: string }>>();
    for (const row of coveredEnvironments) {
      const list = byProject.get(row.cloudTargetId) ?? [];
      list.push({ environmentId: row.environmentId, installId: row.installId });
      byProject.set(row.cloudTargetId, list);
    }
    // One id and one time for the entries of this click, so a reader of several of them sees one
    // event, and a list narrowed to a time has all of them or none.
    const installEvent = randomUUID();
    const clickedAt = await clickTime(client);
    for (const [cloudTargetId, envs] of byProject) {
      const hiddenFromCaller = hiddenSet.has(cloudTargetId);
      const projectInstallIds = [...new Set(envs.map(env => env.installId))].sort();
      const overrodeCopyAnswer = envs.some(env => Boolean(copyAnswerMatch(replay, env.installId, env.environmentId)));
      await client.query(`INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details, occurred_at)
        VALUES ($1, $2, $3, 'install_take_over', 'succeeded', $4::jsonb, $5::timestamptz)`,
      [actor.organizationId, cloudTargetId, actor.actor, JSON.stringify({
        label: INSTALL_TAKE_OVER_LABEL, confirmation: request.mode === 'all' ? 'one_click' : 'typed_install_id',
        ...(overridden ? { confirmedWarnings: ['copied_database'] } : {}),
        installId: target, installIds: projectInstallIds, previousInstallId: identity.installId,
        installEvent,
        environmentCount: envs.length,
        anotherInstallSeenAt: seenByProject.get(cloudTargetId) ?? null,
        ...(hiddenFromCaller ? { coveredWhileHiddenFromActor: true } : {}),
        ...(overrodeCopyAnswer ? { overrodeCopyAnswer: true } : {}),
      }), clickedAt]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  // The answer names projects and environments: leave out those the account cannot reach.
  return installIdentitySummary(pool, actor.organizationId, hidden, actor.actor);
}

/**
 * Closes the take-over notice of the signed-in account (`{ event }`, as the notice gave it). The
 * notice is kept per account on the server: closing it is recorded in Activity, on a project the
 * account reaches, and the notice is not shown to this account again in any browser. Another
 * account's notice is not touched. A request that names no notice of this account changes nothing.
 */
export async function closeTakeOverNotice(pool: Pool, actor: ActorContext, input: unknown) {
  const event = (input && typeof input === 'object' ? input as { event?: unknown } : {}).event;
  if (typeof event !== 'string' || !event.trim() || event.length > 100) {
    throw new InstallTakeOverError('Send the event of the notice to close.');
  }
  const hidden = hiddenTargetsOf(actor);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532147)');
    const identity = (await readIdentity(client, 'FOR UPDATE'))!;
    const own = [identity.installId, ...identity.ownPreviousInstallIds];
    const notice = await recentHiddenTakeOver(client, actor.organizationId, own, hidden, actor.actor);
    if (notice && notice.event === event) {
      await client.query(`INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
        VALUES ($1, $2, $3, $4, 'succeeded', $5::jsonb)`,
      [actor.organizationId, notice.cloudTargetId, actor.actor, INSTALL_TAKE_OVER_NOTICE_CLOSED_ACTION,
        JSON.stringify({ label: INSTALL_TAKE_OVER_NOTICE_CLOSED_LABEL, installEvent: notice.event })]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return installIdentitySummary(pool, actor.organizationId, hidden, actor.actor);
}

/**
 * The answer "No, this is a copy" (`answer: 'copy'`): work on those environments keeps asking
 * first (`copied_database`) and the question is no longer shown on every page. `answer:
 * 'ask_again'` clears it. Recorded in Activity once per reachable project, so an account cannot
 * answer for or clear answers on environments in projects it cannot reach, and accounts that reach
 * none of those projects see no entry.
 */
export async function answerInstallCopy(pool: Pool, actor: ActorContext, input: unknown) {
  const answer = (input && typeof input === 'object' ? input as { answer?: unknown } : {}).answer;
  if (answer !== 'copy' && answer !== 'ask_again') {
    throw new InstallTakeOverError('Send answer "copy" or "ask_again".');
  }
  const hidden = hiddenTargetsOf(actor);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532147)');
    const identity = (await readIdentity(client, 'FOR UPDATE'))!;
    const candidates = await takeOverCandidates(
      client, actor.organizationId, [identity.installId, ...identity.ownPreviousInstallIds], hidden,
    );
    if (!candidates.length) {
      throw new InstallTakeOverError('No environment here came from another install\'s database, so there is nothing to answer.', 409);
    }
    const byProject = new Map<string, Array<{ installId: string; environmentId: string }>>();
    for (const candidate of candidates) {
      for (const env of candidate.environments) {
        const list = byProject.get(env.cloudTargetId) ?? [];
        list.push({ installId: candidate.installId, environmentId: env.environmentId });
        byProject.set(env.cloudTargetId, list);
      }
    }
    const replay = answer === 'ask_again'
      ? await replayCopyAnswers(client, actor.organizationId, buildTokensByInstallId([...byProject.values()].flat()))
      : null;
    // One id and one time for the entries of this click, so a reader of several of them sees one
    // event, and a list narrowed to a time has all of them or none.
    const installEvent = randomUUID();
    const clickedAt = await clickTime(client);
    for (const [cloudTargetId, pairs] of byProject) {
      if (replay && !pairs.some(pair => Boolean(copyAnswerMatch(replay, pair.installId, pair.environmentId)))) {
        continue;
      }
      const installIds = [...new Set(pairs.map(pair => pair.installId))].sort();
      const scopeTokens = pairs.map(pair => copyScopeToken(pair.installId, pair.environmentId));
      await client.query(`INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details, occurred_at)
        VALUES ($1, $2, $3, $4, 'succeeded', $5::jsonb, $6::timestamptz)`,
      [actor.organizationId, cloudTargetId, actor.actor,
        answer === 'copy' ? 'install_copy_confirmed' : 'install_copy_answer_cleared', JSON.stringify({
          label: INSTALL_COPY_ANSWER_LABEL, installIds, installEvent,
          environmentCount: pairs.length,
          environmentScope: scopeTokens,
        }), clickedAt]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  // The answer names projects and environments: leave out those the account cannot reach.
  return installIdentitySummary(pool, actor.organizationId, hidden, actor.actor);
}

/** Activity actions of the two answers to a records-copy hold (see `recordsCopyHolds`). */
export const RECORDS_COPY_REPLACED_ACTION = 'records_copy_replaced';
export const OTHER_COPY_STOPPED_ACTION = 'records_copy_other_stopped';

/**
 * The answer to "the records copy in the bucket is newer than this database" for one environment:
 * this database's records replace that copy (exactly the generation the page showed). The user types
 * the environment's name, because what was made since this database's backup is then in no record,
 * and the next change could delete it: that change waits for review whatever the environment's
 * settings say, and its review names every delete (see `firstChangeAfterRecordsReplaced`).
 * An environment the account cannot reach is answered like one that does not exist.
 */
export async function replaceRecordsCopyWithDatabase(pool: Pool, actor: ActorContext, environmentId: string, input: unknown) {
  const body = (input && typeof input === 'object' ? input : {}) as { bucketGeneration?: unknown; confirmation?: unknown };
  const hidden = hiddenTargetsOf(actor);
  const missing = () => new InstallTakeOverError('Environment not found.', 404);
  if (!isUuidLike(environmentId)) throw missing();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [environment] } = await client.query<{ name: string; cloudTargetId: string }>(`SELECT e.name,
        e.cloud_target_id::text AS "cloudTargetId" FROM environments e
      WHERE e.organization_id = $1 AND e.id = $2 AND NOT (e.cloud_target_id = ANY ($3::uuid[])) FOR UPDATE`,
    [actor.organizationId, environmentId, hidden]);
    if (!environment) throw missing();
    const [hold] = await recordsCopyHolds(client, actor.organizationId, { environmentIds: [environmentId] });
    if (!hold || hold.kind !== 'records_copy_newer') {
      throw new InstallTakeOverError("This environment's records copy needs no decision now. Reload the page.", 409);
    }
    const generation = typeof body.bucketGeneration === 'string' ? body.bucketGeneration : '';
    if (!hold.bucketGeneration || generation !== hold.bucketGeneration) {
      throw new InstallTakeOverError('The records copy in the bucket changed since this page loaded. Reload the page and check again.', 409);
    }
    if (typeof body.confirmation !== 'string' || body.confirmation.trim() !== environment.name) {
      throw new InstallTakeOverError("Type the environment's name exactly to confirm.");
    }
    const { acceptBucketCopyAsReplaced } = await import('./environment-records');
    if (!await acceptBucketCopyAsReplaced(client, { organizationId: actor.organizationId, environmentId }, generation)) {
      throw new InstallTakeOverError('The records copy in the bucket changed since this page loaded. Reload the page and check again.', 409);
    }
    await client.query(`INSERT INTO audit_log (organization_id, cloud_target_id, environment_id, actor, action, outcome, details)
      VALUES ($1, $2, $3, $4, $5, 'succeeded', $6::jsonb)`,
    [actor.organizationId, environment.cloudTargetId, environmentId, actor.actor, RECORDS_COPY_REPLACED_ACTION, JSON.stringify({
      label: RECORDS_COPY_REPLACE_LABEL, bucketGeneration: generation, bucketWrittenAt: hold.bucketWrittenAt ?? null,
      environmentName: environment.name,
    })]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return installIdentitySummary(pool, actor.organizationId, hidden, actor.actor);
}

/**
 * The answer to "another running copy of this install": the user says every other database running
 * under this install id is stopped for good. It is a statement about this install, like a take-over,
 * so it ends the hold of every environment; it is allowed only while the account sees one such
 * hold, and Activity gets one entry per project the account reaches that had one.
 */
export async function answerOtherCopyStopped(pool: Pool, actor: ActorContext) {
  const hidden = hiddenTargetsOf(actor);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532147)');
    const hiddenSet = new Set(hidden);
    // The answer is about the other database, so it holds for the whole install (markOtherInstancesStopped):
    // it also releases holds in projects this account cannot reach. Each such project gets its own entry,
    // as a take-over writes one, so whoever reaches it sees who answered.
    const every = (await recordsCopyHolds(client, actor.organizationId)).filter(hold => hold.kind === 'another_running_copy');
    if (!every.some(hold => !hiddenSet.has(hold.cloudTargetId))) {
      throw new InstallTakeOverError('No other running copy of this install was found, so there is nothing to answer.', 409);
    }
    const { markOtherInstancesStopped } = await import('./environment-records');
    await markOtherInstancesStopped(client);
    const clickedAt = await clickTime(client);
    const byProject = new Map<string, RecordsCopyHold[]>();
    for (const hold of every) byProject.set(hold.cloudTargetId, [...byProject.get(hold.cloudTargetId) ?? [], hold]);
    for (const [cloudTargetId, projectHolds] of byProject) {
      await client.query(`INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details, occurred_at)
        VALUES ($1, $2, $3, $4, 'succeeded', $5::jsonb, $6::timestamptz)`,
      [actor.organizationId, cloudTargetId, actor.actor, OTHER_COPY_STOPPED_ACTION, JSON.stringify({
        label: OTHER_COPY_STOPPED_LABEL, environmentCount: projectHolds.length,
        otherInstanceIds: [...new Set(projectHolds.flatMap(hold => hold.otherInstanceId ?? []))].sort(),
        ...(hiddenSet.has(cloudTargetId) ? { answeredWhileHiddenFromActor: true } : {}),
      }), clickedAt]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return installIdentitySummary(pool, actor.organizationId, hidden, actor.actor);
}

/** The time of one click, read once and kept as the database wrote it, for every entry the click writes. */
async function clickTime(client: Queryable): Promise<string> {
  const { rows: [row] } = await client.query<{ at: string }>('SELECT clock_timestamp()::text AS at');
  return row!.at;
}

function isUuidLike(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
