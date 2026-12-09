import type { Pool } from 'pg';
import {
  EXTRA_CHECKED_PERMISSIONS, summarizeProjectAccess, type AccountAccessPort, type GcpProjectAccess, type GcpProjectAccessLevel,
} from '../../core/src/gcp-permissions';
import { hiddenTargetsOf } from './project-reach';

/**
 * What the signed-in Google account may do per GCP project (round 17, table
 * `account_project_access`). Google is asked with `projects.testIamPermissions` (read-only) and
 * the answer is kept for `PROJECT_ACCESS_TTL_MS`, so access is re-checked regularly without
 * asking Google on every page load. Accounts are stored in lower case.
 */

/** A successful check is reused for 15 minutes. */
export const PROJECT_ACCESS_TTL_MS = 15 * 60 * 1000;
/** A check that could not ask Google is retried after one minute. */
export const PROJECT_ACCESS_ERROR_TTL_MS = 60 * 1000;

interface AccessRow {
  account: string;
  project_id: string;
  granted: string[];
  level: GcpProjectAccessLevel;
  error: string | null;
  checked_at: Date;
}

function normalizeAccount(account: string): string {
  return account.trim().toLowerCase();
}

/**
 * The permissions asked about for one control only (`EXTRA_CHECKED_PERMISSIONS`) were added one by
 * one, so a stored answer may be older than the question. Each stored answer therefore records
 * which of them Google was asked about, as `asked:<permission>` entries next to the granted
 * permissions (no schema change; `summarizeProjectAccess` drops them from `granted`). An answer
 * without the entry does not say whether the account holds that permission: it is reported as
 * `unknown` (never gated on) and the answer counts as stale, so Google is asked again.
 */
const ASKED_PREFIX = 'asked:';
const askedMarkers = () => EXTRA_CHECKED_PERMISSIONS.map(permission => `${ASKED_PREFIX}${permission}`);

/** Rebuilt from the stored permissions, so a change to the capability catalog applies at once. */
function toAccess(row: AccessRow): GcpProjectAccess {
  const access = summarizeProjectAccess(row.project_id, row.granted, row.account, row.checked_at.toISOString());
  const unknown = EXTRA_CHECKED_PERMISSIONS.filter(permission =>
    !row.granted.includes(permission) && !row.granted.includes(`${ASKED_PREFIX}${permission}`));
  return { ...access, ...(row.error ? { error: row.error } : {}), ...(unknown.length ? { unknown } : {}) };
}

export async function readCachedProjectAccess(pool: Pool, account: string, projectId: string): Promise<GcpProjectAccess | null> {
  const { rows } = await pool.query<AccessRow>(
    'SELECT * FROM account_project_access WHERE account = $1 AND project_id = $2',
    [normalizeAccount(account), projectId],
  );
  return rows[0] ? toAccess(rows[0]) : null;
}

/** Stores one check. `access.account` must be set. */
export async function upsertProjectAccess(pool: Pool, access: GcpProjectAccess): Promise<GcpProjectAccess> {
  if (!access.account) throw new Error('A project access check must name the account it checked.');
  const { rows } = await pool.query<AccessRow>(
    `INSERT INTO account_project_access (account, project_id, granted, level, error, checked_at)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6)
     ON CONFLICT (account, project_id) DO UPDATE SET granted = EXCLUDED.granted, level = EXCLUDED.level,
       error = EXCLUDED.error, checked_at = EXCLUDED.checked_at
     RETURNING *`,
    [normalizeAccount(access.account), access.projectId,
      JSON.stringify([...access.granted.filter(permission => !permission.startsWith(ASKED_PREFIX)), ...askedMarkers()]), access.level,
      access.error ?? null, access.checkedAt],
  );
  return toAccess(rows[0]!);
}

/** Every cached project for the account, by project id. */
export async function listProjectAccess(pool: Pool, account: string): Promise<GcpProjectAccess[]> {
  const { rows } = await pool.query<AccessRow>(
    'SELECT * FROM account_project_access WHERE account = $1 ORDER BY project_id',
    [normalizeAccount(account)],
  );
  return rows.map(toAccess);
}

/** Forgets everything cached for the account (sign-out). Returns the number of rows removed. */
export async function deleteProjectAccess(pool: Pool, account: string): Promise<number> {
  const result = await pool.query('DELETE FROM account_project_access WHERE account = $1', [normalizeAccount(account)]);
  return result.rowCount ?? 0;
}

export function isProjectAccessFresh(access: Pick<GcpProjectAccess, 'checkedAt' | 'error' | 'unknown'>, now = Date.now()): boolean {
  // Stored before Soldeck asked about every permission it checks now: ask Google again.
  if (access.unknown?.length) return false;
  const age = now - Date.parse(access.checkedAt);
  return Number.isFinite(age) && age >= 0 && age < (access.error ? PROJECT_ACCESS_ERROR_TTL_MS : PROJECT_ACCESS_TTL_MS);
}

const inFlight = new Map<string, Promise<GcpProjectAccess>>();

/**
 * The account's access in a project: the cached answer while fresh, otherwise asks Google through
 * `port.checkProject` and stores the answer. `refresh` always asks Google. Never throws for
 * "denied": a project Google would not answer for comes back with `error` set (then nothing is gated).
 */
export async function resolveProjectAccess(
  pool: Pool,
  port: AccountAccessPort,
  account: string,
  projectId: string,
  options: { refresh?: boolean; now?: number } = {},
): Promise<GcpProjectAccess> {
  if (!options.refresh) {
    const cached = await readCachedProjectAccess(pool, account, projectId);
    if (cached && isProjectAccessFresh(cached, options.now)) return cached;
  }
  const key = `${normalizeAccount(account)}\n${projectId}`;
  const running = inFlight.get(key);
  if (running) return running;
  const check = (async () => {
    let access: GcpProjectAccess;
    try {
      access = await port.checkProject(projectId);
    } catch (error) {
      access = {
        ...summarizeProjectAccess(projectId, [], account),
        error: error instanceof Error && error.message ? error.message : 'Google Cloud could not be asked.',
      };
    }
    // The cache is keyed by the account Soldeck is signed in as, whatever the adapter reports.
    return upsertProjectAccess(pool, { ...access, account: normalizeAccount(account), projectId });
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, check);
  return check;
}

export interface AccessProject {
  /** Soldeck's id for the connected project, or null for a project Soldeck does not manage. */
  cloudTargetId: string | null;
  projectId: string;
  /** The project's name as Soldeck shows it (falls back to the project id). */
  name: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECT_ID_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/**
 * The GCP project behind a Cloud Target id (connected projects of the Organization, newest first)
 * or a GCP project id. Null when the id names nothing Soldeck knows and is not a valid project id.
 *
 * `scope`: the Organization id, or the signed-in actor. For an actor, a stored project it cannot
 * reach (docs/adr/0006) is answered like one Soldeck does not know: its Cloud Target id gives null,
 * its GCP project id gives the project id alone, without Soldeck's id or name for it.
 */
export async function findAccessProject(
  pool: Pool, scope: string | { organizationId: string; hiddenCloudTargetIds?: readonly string[] }, idOrProjectId: string,
): Promise<AccessProject | null> {
  const organizationId = typeof scope === 'string' ? scope : scope.organizationId;
  const hidden = hiddenTargetsOf(scope);
  const value = idOrProjectId.trim();
  if (UUID_PATTERN.test(value)) {
    const { rows } = await pool.query<{ id: string; project_id: string; display_name: string }>(
      `SELECT id, project_id, display_name FROM cloud_targets
       WHERE organization_id = $1 AND id = $2 AND disconnected_at IS NULL AND NOT (id = ANY($3::uuid[]))`,
      [organizationId, value, hidden],
    );
    const row = rows[0];
    return row ? { cloudTargetId: row.id, projectId: row.project_id, name: row.display_name || row.project_id } : null;
  }
  if (!PROJECT_ID_PATTERN.test(value)) return null;
  const { rows } = await pool.query<{ id: string; display_name: string }>(
    `SELECT id, display_name FROM cloud_targets
     WHERE organization_id = $1 AND project_id = $2 AND disconnected_at IS NULL AND NOT (id = ANY($3::uuid[]))`,
    [organizationId, value, hidden],
  );
  const row = rows[0];
  return { cloudTargetId: row?.id ?? null, projectId: value, name: row?.display_name || value };
}
