import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import {
  INSTALL_CONFLICT_CODE, INSTALL_COPY_ANSWER_LABEL, INSTALL_TAKE_OVER_LABEL, InstallConflictError, installConflict,
  installConflictFromDatabaseError, installConflictWarning, isInstallId, LIVE_INSTALL_WINDOW_HOURS, shortInstallId,
  type InstallConflict, type InstallConflictKind, type InstallIdentitySummary, type InstallTakeOverCandidate,
  type OwnershipContext,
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

/** Why this environment may not be changed from this install, or null. */
export async function environmentInstallConflict(
  db: Queryable, organizationId: string, environmentId: string,
): Promise<InstallConflict | null> {
  const { rows: [row] } = await db.query<{ kind: InstallConflictKind; otherInstallId: string }>(
    `SELECT kind, other_install_id AS "otherInstallId" FROM soldeck_environment_install_conflict($1::uuid, $2::uuid)`,
    [organizationId, environmentId]);
  return row ? installConflict(row.kind, row.otherInstallId) : null;
}

/** Conflicts for several environments at once (missing ones are not in conflict). */
export async function environmentInstallConflicts(
  db: Queryable, organizationId: string, environmentIds: readonly string[],
): Promise<Map<string, InstallConflict>> {
  const result = new Map<string, InstallConflict>();
  if (!environmentIds.length) return result;
  const { rows } = await db.query<{ environmentId: string; kind: InstallConflictKind; otherInstallId: string }>(
    `SELECT ids.id::text AS "environmentId", c.kind, c.other_install_id AS "otherInstallId"
     FROM unnest($2::uuid[]) AS ids(id)
     CROSS JOIN LATERAL soldeck_environment_install_conflict($1::uuid, ids.id) c`,
    [organizationId, [...new Set(environmentIds)]]);
  for (const row of rows) result.set(row.environmentId, installConflict(row.kind, row.otherInstallId));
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
 * Records GCP evidence that another install runs this environment (its state marker, or a
 * resource's labels). Idempotent; keeps the first detection time. Never records this install's own ids.
 */
export async function recordInstallConflict(db: Queryable, input: {
  /** Omitted: the environment's own organization. */
  organizationId?: string; environmentId: string; kind: Exclude<InstallConflictKind, 'copied_database'>;
  otherInstallId: string; evidence?: Record<string, unknown>;
}): Promise<boolean> {
  const other = input.otherInstallId.trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,63}$/.test(other) || !isUuidLike(input.environmentId)) return false;
  const { rowCount } = await db.query(`INSERT INTO environment_install_conflicts
      (organization_id, environment_id, kind, other_install_id, evidence)
    SELECT e.organization_id, e.id, $3, $4, $5::jsonb FROM environments e, soldeck_install me
    WHERE ($1::uuid IS NULL OR e.organization_id = $1) AND e.id = $2::uuid AND me.singleton
      AND $4 <> me.install_id::text AND NOT ($4 = ANY (me.own_previous_install_ids::text[]))
    ON CONFLICT (organization_id, environment_id, kind, other_install_id)
    DO UPDATE SET last_detected_at = clock_timestamp(), evidence = EXCLUDED.evidence`,
  [input.organizationId ?? null, input.environmentId, input.kind, other, JSON.stringify(input.evidence ?? {})]);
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
 * Recent evidence that another install still runs one of these environments: its state marker or
 * a resource labelled with its id, seen within `LIVE_INSTALL_WINDOW_HOURS` (recorded by
 * `recordInstallConflict`). Null when there is none.
 */
async function liveInstallEvidence(
  db: Queryable, organizationId: string, candidateIds: readonly string[], own: readonly string[],
  hiddenCloudTargetIds: readonly string[] = [],
): Promise<InstallIdentitySummary['liveInstall']> {
  if (!candidateIds.length) return null;
  const { rows: [row] } = await db.query<{ lastSeenAt: Date | null; environmentCount: number }>(`SELECT
      max(c.last_detected_at) AS "lastSeenAt", count(DISTINCT c.environment_id)::int AS "environmentCount"
    FROM environment_install_conflicts c
    JOIN environments e ON (e.organization_id, e.id) = (c.organization_id, c.environment_id)
    WHERE c.organization_id = $1 AND e.install_id::text = ANY ($2::text[])
      AND NOT (c.other_install_id = ANY ($3::text[]))
      AND NOT (e.cloud_target_id = ANY ($4::uuid[]))
      AND c.last_detected_at > clock_timestamp() - make_interval(hours => $5::int)`,
  [organizationId, [...candidateIds], [...own], [...hiddenCloudTargetIds], LIVE_INSTALL_WINDOW_HOURS]);
  if (!row?.lastSeenAt || !row.environmentCount) return null;
  return { lastSeenAt: row.lastSeenAt.toISOString(), environmentCount: row.environmentCount, windowHours: LIVE_INSTALL_WINDOW_HOURS };
}

/** Audit actions that record the user's answer to "Is this install replacing the original?". */
export const INSTALL_COPY_ANSWER_ACTIONS = ['install_copy_confirmed', 'install_copy_answer_cleared'] as const;

/**
 * One-way token identifying one (install id, environment) pair in a copy-answer audit entry, so
 * answering for reachable environments never answers for hidden environments and never writes
 * environment or project identifiers into an organisation-wide audit row.
 */
function copyScopeToken(installId: string, environmentId: string): string {
  return createHash('sha256').update(`${installId}:${environmentId}`).digest('hex').slice(0, 24);
}

function candidateScopeTokens(candidates: readonly InstallTakeOverCandidate[]): string[] {
  return candidates.flatMap(candidate => candidate.environments.map(env => copyScopeToken(candidate.installId, env.environmentId)));
}

function singleCloudTargetId(candidates: readonly InstallTakeOverCandidate[]): string | null {
  const targets = new Set(candidates.flatMap(candidate => candidate.environments.map(env => env.cloudTargetId)));
  return targets.size === 1 ? [...targets][0] : null;
}

/**
 * Resolves whether every visible candidate environment is covered by a recorded "No, this is a
 * copy" answer that has not been cleared since. Answers written before environment-scoped tokens
 * existed fall back to matching `installIds`.
 */
async function activeCopyAnswer(
  db: Queryable, organizationId: string, candidates: readonly InstallTakeOverCandidate[],
): Promise<{ answeredAt: string; actor: string } | null> {
  if (!candidates.length) return null;
  const { rows } = await db.query<{
    action: string; actor: string; occurredAt: Date; details: { installIds?: unknown; environmentScope?: unknown };
  }>(
    `SELECT action, actor, occurred_at AS "occurredAt", details FROM audit_log
     WHERE organization_id = $1 AND action = ANY ($2::text[])
     ORDER BY occurred_at ASC, id ASC`,
    [organizationId, [...INSTALL_COPY_ANSWER_ACTIONS]],
  );
  if (!rows.length) return null;
  type RecordEntry = { actor: string; answeredAt: string; order: number };
  const coveredTokens = new Map<string, RecordEntry>();
  const legacyInstallIds = new Map<string, RecordEntry>();
  const clearedTokens = new Set<string>();

  rows.forEach((row, order) => {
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

  let latest: RecordEntry | null = null;
  for (const candidate of candidates) {
    for (const environment of candidate.environments) {
      const token = copyScopeToken(candidate.installId, environment.environmentId);
      const match = coveredTokens.get(token) ?? (!clearedTokens.has(token) ? legacyInstallIds.get(candidate.installId) : undefined);
      if (!match) return null;
      if (!latest || match.order > latest.order) latest = match;
    }
  }
  return latest ? { answeredAt: latest.answeredAt, actor: latest.actor } : null;
}

/** `hiddenCloudTargetIds`: projects the signed-in account cannot reach; their conflicts are left out. */
export async function installIdentitySummary(
  db: Queryable, organizationId: string, hiddenCloudTargetIds: readonly string[] = [],
): Promise<InstallIdentitySummary> {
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
    copyAnswer,
    askTakeOver: candidates.length > 0 && copyAnswer === null,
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
  return `Another Soldeck install was seen working on ${environments} in the last ${live.windowHours} hours, so it may still be running. ` +
    'If it is, both installs may change the same resources. Continue only if it has stopped for good.';
}

/** The same warning when the other install was seen only on Environments the account cannot be told about. */
export const LIVE_INSTALL_ELSEWHERE_WARNING =
  `Another Soldeck install was seen working with this previous install id in the last ${LIVE_INSTALL_WINDOW_HOURS} hours, so it may still be running. ` +
  'If it is, both installs may change the same resources. Continue only if it has stopped for good.';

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
 * has an Environment in a project the account can reach, and the answer, the question asked first
 * and the Activity entry count and name only those. An id whose Environments are all out of reach
 * is not offered and cannot be taken over (409, as if there were none). Environments of a taken id
 * in a project out of reach are this install's again as well, unnamed and uncounted.
 */
export async function takeOverInstall(pool: Pool, actor: ActorContext, raw: InstallTakeOverRequest | unknown) {
  const { body: input, confirmed } = splitConfirmOverrides(raw);
  const request = parseTakeOverRequest(input);
  if (request.mode === 'typed' && !request.typed) throw new InstallTakeOverError('Type the previous install id shown on screen to confirm.');
  const hidden = hiddenTargetsOf(actor);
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
    const live = await liveInstallEvidence(client, actor.organizationId, candidateIds, own, hidden);
    let taken: string[];
    let overridden = false;
    if (request.mode === 'all') {
      if (request.expected && (request.expected.length !== candidateIds.length || !candidateIds.every(id => request.expected!.includes(id)))) {
        throw new InstallTakeOverError('The environments to take over changed since this page loaded. Reload the page and check again.', 409);
      }
      // Asked when another install was seen recently on any Environment of these ids, also one in a
      // project the account cannot reach: the take-over covers it too. The sentence then names no
      // number, and the summary and the Activity entry stay with what the account can see.
      const liveAnywhere = live ?? (hidden.length ? await liveInstallEvidence(client, actor.organizationId, candidateIds, own) : null);
      if (liveAnywhere) {
        requireOverrides(confirmed, [{ code: 'copied_database', message: live ? liveInstallWarning(live) : LIVE_INSTALL_ELSEWHERE_WARNING }]);
        overridden = true;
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
    // The id this database was most recently copied from becomes the install id again.
    const copiedFrom = [...identity.previousInstallIds].reverse()
      .find(entry => entry.reason === 'database_copied' && taken.includes(entry.installId))?.installId;
    const target = copiedFrom ?? taken[0];
    const alsoOwn = taken.filter(id => id !== target);
    const takenCandidates = candidates.filter(candidate => taken.includes(candidate.installId));
    const environmentCount = takenCandidates.reduce((sum, candidate) => sum + candidate.environmentCount, 0);
    const entry = { installId: identity.installId, reason: 'take_over', until: new Date().toISOString(), replacedBy: target,
      ...(alsoOwn.length ? { alsoTakenOver: alsoOwn } : {}) };
    await client.query(`UPDATE soldeck_install SET install_id = $1::uuid,
        own_previous_install_ids = own_previous_install_ids || install_id || $3::uuid[],
        previous_install_ids = previous_install_ids || jsonb_build_array($2::jsonb), updated_at = clock_timestamp()
      WHERE singleton`, [target, JSON.stringify(entry), alsoOwn]);
    // The entry belongs to one project only when every Environment of the ids taken over is in it,
    // counting the ones the account cannot reach: otherwise an account that reaches only those
    // would find no record of a take-over that covered its Environments.
    const { rows: projects } = await client.query<{ cloudTargetId: string }>(
      `SELECT DISTINCT e.cloud_target_id::text AS "cloudTargetId" FROM environments e
       WHERE e.organization_id = $1 AND e.install_id::text = ANY ($2::text[])`, [actor.organizationId, taken]);
    await client.query(`INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
      VALUES ($1, $2, $3, 'install_take_over', 'succeeded', $4::jsonb)`,
    [actor.organizationId, projects.length === 1 ? projects[0].cloudTargetId : null, actor.actor, JSON.stringify({
      label: INSTALL_TAKE_OVER_LABEL, confirmation: request.mode === 'all' ? 'one_click' : 'typed_install_id',
      ...(overridden ? { confirmedWarnings: ['copied_database'] } : {}),
      installId: target, installIds: taken, previousInstallId: identity.installId, environmentCount,
      anotherInstallSeenAt: live?.lastSeenAt ?? null,
    })]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  // The answer names projects and environments: leave out those the account cannot reach.
  return installIdentitySummary(pool, actor.organizationId, hidden);
}

/**
 * The answer "No, this is a copy" (`answer: 'copy'`): work on those environments keeps asking
 * first (`copied_database`) and the question is no longer shown on every page. `answer:
 * 'ask_again'` clears it. Recorded in Activity for reachable environments only, so an account
 * cannot answer for or clear answers on environments in projects it cannot reach.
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
    if (answer === 'copy' && !candidates.length) {
      throw new InstallTakeOverError('No environment here came from another install\'s database, so there is nothing to answer.', 409);
    }
    await client.query(`INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
      VALUES ($1, $2, $3, $4, 'succeeded', $5::jsonb)`,
    [actor.organizationId, singleCloudTargetId(candidates), actor.actor,
      answer === 'copy' ? 'install_copy_confirmed' : 'install_copy_answer_cleared', JSON.stringify({
        label: INSTALL_COPY_ANSWER_LABEL, installIds: candidates.map(candidate => candidate.installId),
        environmentCount: candidates.reduce((sum, candidate) => sum + candidate.environmentCount, 0),
        environmentScope: candidateScopeTokens(candidates),
      })]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  // The answer names projects and environments: leave out those the account cannot reach.
  return installIdentitySummary(pool, actor.organizationId, hidden);
}

function isUuidLike(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
