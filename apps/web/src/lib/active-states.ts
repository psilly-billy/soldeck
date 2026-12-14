/**
 * Statuses of work that is still in flight. One list each, so the workspace poll, the detail pages
 * and the activity views agree on when a deployment or an Operation has finished.
 */

/** A deployment that is still building, migrating or rolling out. */
export const ACTIVE_DEPLOYMENT_STATES: ReadonlySet<string> = new Set(['queued', 'building', 'migrating', 'rolling_out']);

/** A day-2 Operation that waits for its confirmation, is queued, or is running. */
export const ACTIVE_OPERATION_STATES: ReadonlySet<string> = new Set(['awaiting_confirmation', 'queued', 'running']);
