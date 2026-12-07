import type { Pool, PoolClient } from 'pg';
import { EnvironmentLockedError } from '../../core/src/managed-resources';
import { assertNoActiveStateMove } from './state-location';
import { assertEnvironmentNotInConflict } from './install-identity';

export const activeOwnershipStatuses = "('planning', 'awaiting_confirmation', 'executing', 'recovery_required')";

/**
 * `confirmed`: the request's accepted warnings. An environment from a copy of another install's
 * database asks first (`copied_database`, HTTP 409 `confirmation_required`) before any structural
 * change, apply, delete, replace, teardown or ownership change. `null`: the caller gates that
 * warning itself (or only previews).
 */
export async function assertOwnershipEnvironmentAvailable(
  db: Pool | PoolClient, organizationId: string, environmentId: string, confirmed: ReadonlySet<string> | null,
) {
  if (confirmed) await assertEnvironmentNotInConflict(db, organizationId, environmentId, confirmed);
  const change = await db.query(`SELECT 1 FROM resource_ownership_changes
    WHERE organization_id = $1 AND environment_id = $2 AND status IN ${activeOwnershipStatuses}
      AND (status <> 'awaiting_confirmation' OR expires_at > clock_timestamp()) LIMIT 1`,
  [organizationId, environmentId]);
  if (change.rowCount) throw new EnvironmentLockedError('This Environment has an active ownership change.');
  // Every structural change, teardown and Environment mutation passes here: none may start while
  // the project's OpenTofu state is being moved to another bucket.
  await assertNoActiveStateMove(db, organizationId, [environmentId], message => new EnvironmentLockedError(message));
}
