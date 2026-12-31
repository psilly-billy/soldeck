/**
 * Plain-language text for messages Soldeck stored or returned with engine words in them.
 *
 * Error and status messages are saved in database rows (`structural_changes.error_message`,
 * teardown recovery reasons, ownership changes, operations…) and some still come from the worker
 * in engine terms ("Saved OpenTofu plan was abandoned. Create a new plan."). Rows are never
 * rewritten: this module maps them when they are rendered. Every place that shows a stored or
 * returned message (Activity, change cards, the recovery panel, the inspector, API errors) goes
 * through `plainMessage`.
 *
 * Rules, in order:
 * 1. Known sentences (current and legacy) are replaced with a plain sentence. They match anywhere
 *    in the message, so a known sentence inside a longer message is replaced and the rest stays.
 * 2. Known templates (with names or HTTP codes in them) are rewritten the same way.
 * 3. A few unmistakable engine phrases are softened ("state bucket" → "records bucket").
 * Anything else passes through unchanged. Raw Google Cloud errors contain none of these phrases,
 * so they are left as they are. The function is idempotent: its output never matches a rule again.
 *
 * Pure module: no React, no fetching.
 */

const START_AGAIN = 'Start the change again to get a new preview.';
const PREPARE_TEARDOWN_AGAIN = 'Prepare the teardown again.';

/** Exact sentences (current and legacy wording) → plain sentence. Keys are matched literally. */
const KNOWN_SENTENCES: ReadonlyArray<readonly [string, string]> = [
  // Discarded / missing change previews.
  ['Saved OpenTofu plan was abandoned. Create a new plan.', `This change preview was discarded. ${START_AGAIN}`],
  ['This saved OpenTofu plan was abandoned. Create a new plan.', `This change preview was discarded. ${START_AGAIN}`],
  ['Saved OpenTofu plan was abandoned and cannot be applied.', `This change preview was discarded, so it can no longer be applied. ${START_AGAIN}`],
  ['Saved OpenTofu plan bundle was abandoned and cannot be reused.', `This change preview was discarded, so it can no longer be applied. ${START_AGAIN}`],
  ['This saved OpenTofu plan was abandoned.', 'This change preview was discarded.'],
  ['Saved OpenTofu plan is unavailable for this change. Re-plan if it predates durable plans.', `Soldeck could not find the saved preview for this change. ${START_AGAIN}`],
  ['Saved OpenTofu plan is unavailable for this change.', `Soldeck could not find the saved preview for this change. ${START_AGAIN}`],
  ['Saved OpenTofu plan bundle is unavailable or does not match this scope.', `Soldeck could not find the saved preview for this change. ${START_AGAIN}`],
  ['Saved OpenTofu plan is unavailable.', `Soldeck could not find the saved preview for this change. ${START_AGAIN}`],
  ['Saved OpenTofu plan uses an outdated database metadata format. Re-plan this Environment change before applying.', `This change preview was made by an older version of Soldeck. ${START_AGAIN}`],
  ["This saved plan was made before the project's OpenTofu state moved to a new bucket. Plan the change again.", `This change preview was made before Soldeck moved its records for this project to a new bucket. ${START_AGAIN}`],
  ['Saved OpenTofu plan bundle is incomplete or invalid.', `The saved preview for this change is damaged and cannot be used. ${START_AGAIN}`],
  ['Saved OpenTofu plan bundle failed integrity verification.', `The saved preview for this change is damaged and cannot be used. ${START_AGAIN}`],
  ['Saved OpenTofu plan metadata is incomplete or invalid.', `The saved preview for this change is damaged and cannot be used. ${START_AGAIN}`],
  ['The saved plan bundle could not be verified.', 'Soldeck could not check the saved preview for this change.'],
  ['OpenTofu returned invalid or incomplete saved plan details.', 'The saved preview for this change was incomplete.'],
  ['OpenTofu did not return a plan summary.', 'Soldeck could not read the change preview.'],
  ['OpenTofu returned an invalid plan summary.', 'Soldeck could not read the change preview.'],
  ['The durable checkpoint references a different plan digest.', 'The saved progress of this change does not match its preview.'],
  ['Missing plan digest.', 'The saved progress of this change has no preview.'],
  ['No verified recovery state recorded for this saved plan.', 'Soldeck has no checked progress for this change.'],
  ['Resource is missing from the desired plan.', 'This resource is missing from the change preview.'],
  ['Resource is missing from the saved plan.', 'This resource is missing from the change preview.'],
  ['The saved plan must contain exactly one Cloud Run service import and no other actions.', 'The preview contained more than taking over this one Cloud Run service, so Soldeck stopped.'],
  ['Apply requires a saved plan and completed confirmation.', 'Approve the change preview before it can be applied.'],
  ['Recovery requires a saved plan and an OpenTofu recovery adapter.', 'This worker cannot recover this change.'],
  ['The saved plan has an apply receipt. Reverify and resume it.', 'This change was already made. Use "Check again and continue".'],
  // Something changed after the preview was made.
  ['OpenTofu backend state changed since planning. Re-plan this Environment change before applying.', `Something in this environment changed after the preview was made. ${START_AGAIN}`],
  ['External database bindings changed. Re-plan this Environment change before applying.', `The databases connected to this environment changed after the preview was made. ${START_AGAIN}`],
  ['Backend state changed during recovery inspection.', "Soldeck's record of this environment changed while it was being checked. Try again."],
  ['Environment IAM cleanup scope changed since planning. Create a fresh plan.', `Access settings in this environment changed after the teardown was prepared. ${PREPARE_TEARDOWN_AGAIN}`],
  ['Service traffic changed or is still reconciling. Refresh the Service and create a new plan.', 'Service traffic changed, or Cloud Run is still updating it. Refresh the Service and start the change again.'],
  // Stored on changes refused before settings changes rolled out; such a change is no longer refused.
  ['Pin Service traffic to explicit serving revisions in Traffic controls, then create a new plan.', "An earlier version of Soldeck refused this change because the service's traffic followed its latest revision. Start the change again: no pinning is needed now."],
  // Another run, locks and leases.
  // Only the opening sentence is replaced: the worker follows it with who took the lock, when, its
  // lock ID and how to release it, and that text is shown as it is. A lock is not always another run.
  ['The OpenTofu backend lock is held.', "The lock on this environment's records is still held."],
  ['The OpenTofu backend lock could not be inspected.', 'Soldeck could not check whether another run was working on this environment.'],
  ['The OpenTofu executor still holds a live lease.', 'Another run is still working on this environment.'],
  ['Another executor acquired this saved plan.', 'Another run took over this change.'],
  // Refused while another change of the environment is under way (one change at a time).
  ['This Environment already has an active structural change.', 'This environment already has a change in progress. Finish or discard it first.'],
  ['This Environment has an active structural change, teardown, deployment, or database operation.', 'Another change, teardown, deployment, or database operation is already running in this environment.'],
  ['The previous OpenTofu executor may still be starting.', 'An earlier run may still be starting. Try again in a minute.'],
  ['The OpenTofu executor lease expired or the checkpoint changed.', 'Soldeck lost track of this run before it finished.'],
  ['The OpenTofu executor lease expired during renewal.', 'Soldeck lost track of this run before it finished.'],
  ['The executor lease expired before OpenTofu could start.', 'Soldeck lost track of this run before it started.'],
  ['Teardown worker lease lost.', 'Soldeck lost track of this teardown while it ran. It tries again.'],
  ['Cloud audit worker lease lost.', 'Soldeck lost track of this cost scan while it ran. It tries again.'],
  ['Worker lease retry could not be queued.', 'Soldeck could not schedule another try of this work.'],
  // Checking a change that stopped part-way ("Check again and continue").
  ['Backend state has not advanced on the recorded lineage. The previous executor may still be starting.',
    "Soldeck's record of this environment has not moved on since the change started, so the change may not have run yet, or an earlier run may still be starting. Try again in a minute."],
  ['Backend state is missing or has not advanced on the recorded lineage.',
    "Soldeck's record of this environment is missing, or is not the one this change started from."],
  ['Persisted or refreshed resource identities differ from the approved plan.',
    'The resources in Google Cloud are not the ones in the approved preview.'],
  ['Backend state changed during verification.', "Soldeck's record of this environment changed while it was being checked. Try again."],
  ['The apply checkpoint changed during recovery.', 'The saved progress of this change changed while it was being checked. Try again.'],
  ['Invalid apply checkpoint.', 'The saved progress of this change could not be read.'],
  ['Saved OpenTofu plan does not record its backend state. Re-plan this Environment change before applying.', `This change preview was made by an older version of Soldeck. ${START_AGAIN}`],
  // Records of the environment.
  ['Invalid OpenTofu backend state version.', "Soldeck's record of this environment could not be read."],
  ['Invalid backend state view.', "Soldeck's record of this environment could not be read."],
  ['OpenTofu applied the plan, but its durable receipt could not be written.', 'The change was made, but Soldeck could not save its record of it.'],
  ['OpenTofu verification found remaining changes.', 'After the change, Soldeck still found differences in Google Cloud.'],
  ['OpenTofu verification found resources remaining.', 'After the teardown, some resources were still in Google Cloud.'],
  ['OpenTofu could not complete the isolated ownership command.', "Soldeck could not update its record of this resource."],
  ['Recovery verified that the isolated state did not change.', "Soldeck checked: its record of this resource did not change."],
  ['OpenTofu execution failed.', 'The change could not be made.'],
  ['OpenTofu apply failed.', 'The change could not be made.'],
  ['OpenTofu launch preparation failed.', 'Soldeck could not start the change.'],
  ['OpenTofu destroy apply did not complete.', 'The teardown did not finish.'],
  ['OpenTofu did not write the provider lockfile for the destroy plan.', 'Soldeck could not prepare the teardown.'],
  ['OpenTofu did not encode every planned Cloud SQL instance.', 'Soldeck could not read the database settings in the change preview.'],
  ['OpenTofu did not encode a valid planned Cloud SQL disk size.', 'Soldeck could not read the database disk size in the change preview.'],
  ['Configure a GCS state bucket for OpenTofu.', 'This worker has no records bucket configured.'],
  ['Configure durable storage for OpenTofu plans and checkpoints.', 'This worker has no records bucket configured.'],
  ['The OpenTofu CLI is unavailable on this worker.', 'Soldeck needs OpenTofu to make changes, and the worker cannot find it. Install OpenTofu or set SOLDECK_TOFU_BIN, then restart the worker.'],
  // Teardown (removing everything in an environment).
  ['This teardown predates saved plans. Create a fresh plan to continue.', `This teardown was prepared by an older version of Soldeck. ${PREPARE_TEARDOWN_AGAIN}`],
  ['This teardown has no confirmed saved plan. Create a fresh plan.', `This teardown has no approved preview. ${PREPARE_TEARDOWN_AGAIN}`],
  ['Teardown confirmation does not match the saved plan.', `The approval does not match the teardown preview. ${PREPARE_TEARDOWN_AGAIN}`],
  ['Confirm the current saved Environment teardown plan digest.', 'Approve the current teardown preview.'],
  ['This adapter cannot verify destruction. Create a fresh plan.', `Soldeck cannot confirm the teardown here. ${PREPARE_TEARDOWN_AGAIN}`],
  ['Destruction already started with this saved plan. Recovery is required.', 'The teardown already started from this preview. Choose how to continue.'],
  ['Destruction could not be verified. Create a fresh plan.', `Soldeck could not confirm that everything was removed. ${PREPARE_TEARDOWN_AGAIN}`],
  ['Saved destroy plan failed integrity verification.', `The saved teardown preview is damaged. ${PREPARE_TEARDOWN_AGAIN}`],
  ['The saved destroy plan could not be verified.', `Soldeck could not check the saved teardown preview. ${PREPARE_TEARDOWN_AGAIN}`],
  ['The saved Environment teardown plan contains a non-destroy operation.', `The teardown preview contained something other than removals, so Soldeck stopped. ${PREPARE_TEARDOWN_AGAIN}`],
  ['Verify whether destruction already completed in GCP, or generate a fresh saved destroy plan.', 'Check whether the teardown already finished in Google Cloud, or prepare the teardown again.'],
  // Cloud Run "reconciling" is Google's word for "still applying an update".
  ['Cloud Run Service is still reconciling. Try again once it settles.', 'Cloud Run is still updating this Service. Try again once it settles.'],
  ['Cloud Run Service is still reconciling.', 'Cloud Run is still updating this Service.'],
  ['Cloud Run changed after submission. The rollout must be reconciled before it can continue.',
    'Cloud Run changed after Soldeck sent this rollout. Choose "Recheck rollout" to check the service before the rollout continues.'],
  ['Unable to confirm Cloud SQL operation status; will retry reconciliation.', 'Unable to confirm the Cloud SQL operation status yet; Soldeck will check again.'],
  // Cost and audit notes.
  ['Managed Resource is in failed state and may have partial drift.', 'Its last change failed, so it may not fully match what Soldeck expects.'],
  ['Tracked as a Managed Resource in Soldeck but not found in live GCP scan (drift).', 'Managed by Soldeck but not found in Google Cloud. It may have been deleted outside Soldeck.'],
  // Worker setup.
  ['Provisioning is not available on this worker. Run the worker with Google Cloud access; it keeps OpenTofu state in a bucket inside each connected project.', 'Creating resources is not available on this worker. Run the worker with Google Cloud access; it keeps its records in a bucket inside each connected project.'],
  ['This project is moving its OpenTofu state to a bucket inside the project. Try again when the move finishes.', 'Soldeck is moving its records for this project to a bucket inside the project. Try again when the move finishes.'],
  ['This worker cannot create state buckets.', 'This worker cannot create the records bucket.'],
  ['A state move is already running for this project.', 'Soldeck is already moving its records for this project.'],
  ['This project has no shared state location to move from.', 'This project does not use the shared bucket, so there is nothing to move.'],
  // Outside-change review notes.
  ["Done by Soldeck: Soldeck created this bucket to keep the project's OpenTofu state.", 'Done by Soldeck: Soldeck created this bucket to keep its records for this project.'],
  // Database changes (users, databases, password rotation) and their switch-over.
  ['Cancelled before cutover approval.', 'Cancelled before the switch-over was approved.'],
  ['Database mutation not found.', 'This database change was not found.'],
  ['Cloud SQL operation principal is missing or does not match this mutation.', 'The account that ran that Cloud SQL operation is missing or does not match this database change.'],
  ['Cloud SQL operation does not match this mutation.', 'That Cloud SQL operation does not match this database change.'],
  ['This structural change is held for a prepared database password cutover and must be released via database cutover approval.', 'This change is waiting for a prepared database password switch-over. Approve the switch-over on the database page to continue.'],
  ['Reverification requires an apply checkpoint and persisted backend state.', 'Soldeck has no saved progress for this change, so it cannot check it again.'],
  ['Prepared cutover change is no longer awaiting release.', 'The prepared password switch-over is no longer waiting for approval.'],
  ['Prepared cutover change cannot be released for this mutation.', 'The prepared password switch-over does not belong to this database change.'],
  ['This Job has an active mutation.', 'This Job has a change in progress.'],
  // Taking over (adopting) or releasing a resource.
  ['Ownership mutation has already started.', 'Soldeck already started taking over or releasing this resource.'],
  ['The preview digest does not match.', 'This preview changed after you opened it. Look at the new preview and try again.'],
  ['The ownership mutation could not be verified.','Soldeck could not confirm whether taking over or releasing this resource finished.'],
  // Legacy records-rebuild and claim messages stored before their wording was made plain.
  ['Nothing changes in Google Cloud and the OpenTofu state is not moved, copied or changed.',
    "Nothing changes in Google Cloud and Soldeck's records of this environment are not moved, copied or changed."],
  ['The OpenTofu state next to this records copy cannot be read, so Soldeck cannot check that the copy knows every resource in it. Nothing was rebuilt.',
    "Soldeck's records next to this records copy cannot be read, so Soldeck cannot check that the copy knows every resource in them. Nothing was rebuilt."],
  ['This records copy says resources were applied, but there is no OpenTofu state next to it. A rebuild would plan to create them again, so nothing was rebuilt.',
    "This records copy says resources were applied, but Soldeck's records are missing next to it. A rebuild would try to create them again, so nothing was rebuilt."],
  ['The OpenTofu state changed after this records copy was written, so the copy may hold older settings than Google Cloud has. It knows every resource in the state. The first change after the rebuild waits for your approval and shows every difference.',
    "Soldeck's records of this environment changed after this records copy was written, so the copy may hold older settings than Google Cloud has. It knows every resource in those records. The first change after the rebuild waits for your approval and shows every difference."],
  ['A claim would leave this resource owned by two OpenTofu states. It was not claimed.',
    'Claiming one resource would leave it tracked in two sets of Soldeck records. It was not claimed.'],
  // Deployments and access the services' accounts need.
  ['Managed Service rollouts require a durable candidate checkpoint.', 'Soldeck could not save the progress of this deployment, so it did not start it.'],
  ['Invalid Cloud SQL runtime user checkpoint.', "Soldeck could not read its saved progress for the service's database user."],
  ['Cannot reconcile runtime Cloud SQL IAM without a project policy etag.', "Soldeck could not read the project's access policy safely, so it did not change database access."],
  ['Cloud SQL returned an unrecognized operation status; will retry reconciliation.', 'Cloud SQL returned an operation status Soldeck does not know; Soldeck will check again.'],
];

/** What a command step was doing, as the worker now says it (`plainTofuStep` in the worker). */
function plainStep(step: string): string {
  if (step === 'plan') return 'preparing the change preview';
  if (step === 'apply') return 'making the change';
  if (step === 'init') return 'getting ready for the change';
  if (step === 'destroy') return 'removing resources';
  if (step === 'import') return 'taking over the resource';
  if (step === 'show') return 'reading its records';
  if (step.startsWith('state')) return 'updating its records';
  return 'the change';
}

type Replacement = string | ((match: string, ...groups: string[]) => string);

/** Templates with a name, a command or an HTTP code in them. */
const KNOWN_PATTERNS: ReadonlyArray<readonly [RegExp, Replacement]> = [
  [/OpenTofu apply outcome is unknown\./g, 'Soldeck could not tell whether the change finished.'],
  // A command that ran too long or was stopped (any step), in the worker's older and current wording.
  [/OpenTofu (plan|apply|init|destroy|import|show|state \w+) timed out: it ran longer than ([^:.]+?) and was stopped, together with the programs it started\./g,
    (_match, step: string, time: string) => `Soldeck stopped ${plainStep(step)} after ${time}: it took too long. The programs it started were stopped too.`],
  [/OpenTofu (plan|apply|init|destroy|import|show|state \w+) was stopped before it finished\./g,
    (_match, step: string) => `Soldeck stopped ${plainStep(step)} before it finished.`],
  [/OpenTofu verification found resources remaining: /g, 'The check after the teardown found resources remaining: '],
  [/OpenTofu (?:plan|apply|destroy|init|import|show|state \w+) failed\. Check this project's permissions/g, "The change could not be made. Check this project's permissions"],
  [/OpenTofu (?:destroy )?(?:plan|apply|destroy|init|import|show|state \w+) failed: /g, 'The change could not be made. Details: '],
  [/OpenTofu backend exclusivity or a zero-change verification plan could not be established\./g, 'Soldeck could not confirm that no other run was working on this environment.'],
  [/Could not verify serving revisions before OpenTofu apply \(HTTP (\d+)\)\./g, 'Could not check the serving revisions before making the change (HTTP $1).'],
  [/OpenTofu destroy completed for Environment "([^"]*)"\./g, 'Removed every resource in environment "$1".'],
  [/Saved destroy plan for Environment "([^"]*)"/g, 'Teardown preview for environment "$1"'],
  [/Refresh discovery and re-plan\./g, 'Refresh the resource list and start the change again.'],
  [/\. Re-plan required\./g, '. Start the change again.'],
  // Granting or removing a service account's access (for example Cloud SQL Client): the same check does
  // both, so the words say neither ("update who has"), and the command that follows says which.
  [/Could not reconcile (\S+) (on|for) project/g, 'Could not update who has $1 $2 project'],
  [/ to reconcile (\S+) \(HTTP/g, ' to update who has $1 (HTTP'],
  [/The OpenTofu state of this environment holds resources this records copy does not know: /g,
    "Soldeck's records of this environment hold resources this records copy does not know: "],
  [/This environment's OpenTofu state is in (gs:\/\/\S+), but this install keeps this project's records in (gs:\/\/\S+)\. Soldeck never moves state during a rebuild, so it rebuilt nothing\./g,
    "Soldeck's records of this environment are in $1, but this install keeps this project's records in $2. Soldeck never moves its records during a rebuild, so it rebuilt nothing."],
  [/Could not update who has (\S+) on project "([^"]*)" after etag retries\./g, 'Could not update who has $1 on project "$2": its access policy kept changing while Soldeck tried.'],
];

/** Unmistakable engine phrases left in other messages. Order matters: longer phrases first. */
const SOFTENINGS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bOpenTofu plan\/state objects\b/g, 'Soldeck record files'],
  [/\bOpenTofu plan\/state object\b/g, 'Soldeck record file'],
  [/\bOpenTofu state objects\b/g, 'Soldeck record files'],
  [/\bOpenTofu state object\b/g, 'Soldeck record file'],
  [/\bSaved OpenTofu plan\b/g, 'Saved change preview'],
  [/\bsaved OpenTofu plan\b/g, 'saved change preview'],
  [/\bOpenTofu plan\b/g, 'change preview'],
  [/\bThis project's Soldeck state bucket\b/g, "Soldeck's records bucket for this project"],
  [/\bthis project's OpenTofu state\b/gi, "Soldeck's records for this project"],
  [/\bSoldeck state bucket\b/g, "Soldeck's records bucket"],
  [/\bstate buckets\b/g, 'records buckets'],
  [/\bstate bucket\b/g, 'records bucket'],
  [/\bState bucket\b/g, 'Records bucket'],
  [/\binstall marker\b/g, 'install record'],
  [/\b(?:Create a new plan|Create a fresh plan|Plan the change again)\./g, 'Start the change again.'],
  [/\bRe-plan this Environment change before applying\./g, 'Start the change again.'],
  [/\(drift\)/g, '(changed outside Soldeck)'],
  [/\bdatabase administration mutation\b/g, 'database change'],
  [/\bdatabase operation or administration mutation\b/g, 'database operation or database change'],
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SENTENCE_RULES: ReadonlyArray<readonly [RegExp, string]> = KNOWN_SENTENCES.map(([from, to]) =>
  // `$` in the replacement would be read as a group reference.
  [new RegExp(escapeRegExp(from), 'g'), to.replace(/\$/g, '$$$$')] as const);

/**
 * The message with engine wording replaced by plain language. `null`/`undefined`/empty pass through
 * as they are, so `plainMessage(row.errorMessage) ?? 'fallback'` keeps working.
 */
export function plainMessage<T extends string | null | undefined>(message: T): T {
  if (!message) return message;
  let text: string = message;
  for (const [pattern, replacement] of SENTENCE_RULES) text = text.replace(pattern, replacement);
  for (const [pattern, replacement] of KNOWN_PATTERNS) {
    text = typeof replacement === 'string' ? text.replace(pattern, replacement) : text.replace(pattern, replacement);
  }
  for (const [pattern, replacement] of SOFTENINGS) text = text.replace(pattern, replacement);
  return text as T;
}

/** For tests: every known stored sentence, so a test can check none of them renders unchanged. */
export const KNOWN_STORED_MESSAGES: readonly string[] = KNOWN_SENTENCES.map(([from]) => from);
