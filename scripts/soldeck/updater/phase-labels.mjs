// Plain-language labels and progress steps for every phase of an in-app update.
// Shared between the maintenance server and the web app's Settings → Updates panel.
// Plain JavaScript with no imports so the outer supervisor can load it before node_modules exist.

const ACTIVE_PHASES = new Set([
  'requested',
  'preparing',
  'waiting_for_work',
  'stopping',
  'backing_up',
  'swapping',
  'installing',
  'starting_new',
  'committed',
  'verifying',
  'rolling_back',
]);

const FINAL_PHASES = new Set([
  'done',
  'cancelled',
  'failed_before_stop',
  'rolled_back',
  'failed_after_migration',
  'needs_manual_repair',
]);

const CANCELLABLE_PHASES = new Set([
  'requested',
  'preparing',
  'waiting_for_work',
]);

/** Short plain-language label for every updater phase. */
export const PHASE_LABELS = Object.freeze({
  requested: 'Starting the update',
  preparing: 'Getting the new version ready',
  waiting_for_work: 'Waiting for a change in Google Cloud to finish',
  backing_up: 'Backing up the database',
  stopping: 'Stopping Soldeck',
  swapping: 'Installing the new version',
  installing: 'Installing the new version',
  starting_new: 'Starting the new version',
  committed: 'Starting the new version',
  verifying: 'Starting the new version',
  rolling_back: 'Returning to the previous version',
  done: 'Update complete',
  cancelled: 'Update cancelled',
  failed_before_stop: 'Update did not start',
  rolled_back: 'Returned to the previous version',
  failed_after_migration: 'Update failed after upgrading the database',
  needs_manual_repair: 'Update needs manual repair',
});

/** Ordered visible steps shown in the update progress list. */
export const PHASE_STEPS = Object.freeze([
  Object.freeze({
    id: 'prepare',
    label: 'Getting the new version ready',
    phases: Object.freeze(['requested', 'preparing']),
  }),
  Object.freeze({
    id: 'wait',
    label: 'Waiting for a change in Google Cloud to finish',
    phases: Object.freeze(['waiting_for_work']),
  }),
  Object.freeze({
    id: 'stop',
    label: 'Stopping Soldeck',
    phases: Object.freeze(['stopping']),
  }),
  Object.freeze({
    id: 'backup',
    label: 'Backing up the database',
    phases: Object.freeze(['backing_up']),
  }),
  Object.freeze({
    id: 'install',
    label: 'Installing the new version',
    phases: Object.freeze(['swapping', 'installing']),
  }),
  Object.freeze({
    id: 'start',
    label: 'Starting the new version',
    phases: Object.freeze(['starting_new', 'committed', 'verifying']),
  }),
]);

/** True while an update is still in progress (including while rolling back). */
export function isActivePhase(phase) {
  return typeof phase === 'string' && ACTIVE_PHASES.has(phase);
}

/** True once an update has ended (succeeded, cancelled, rolled back, or failed). */
export function isFinalPhase(phase) {
  return typeof phase === 'string' && FINAL_PHASES.has(phase);
}

/** True while the user can still cancel the update before Soldeck stops. */
export function isCancellablePhase(phase) {
  return typeof phase === 'string' && CANCELLABLE_PHASES.has(phase);
}
