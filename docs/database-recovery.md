# Soldeck Database Administration Durability, Rotation & Recovery

Soldeck executes Cloud SQL administration mutations (logical databases, users, and password rotation) and Cloud Storage transfer IAM grants through short PostgreSQL transactions and durable state machines so pool connections and locks are never held across cloud API calls.

## Durable Database Administration (`database_admin_mutations`)

Every write to `/api/databases/[id]/logical-databases` or `/api/databases/[id]/users` follows a durable workflow:

1. **Short-transaction admission**: Validates organization scope, the Protected Environment confirmation, and secret ownership, acquires environment locks in deterministic order + the physical instance advisory lock, verifies no active operation/structural change/teardown/admin reservation conflicts, inserts the `database_admin_mutations` row with `status='running', stage='reserved'`, records the `requested` audit entry with the signed-in Google account as actor, and immediately releases the DB connection.
2. **Protected Environment warning**:
   - Creating any **built-in password user**, rotating passwords, or deleting databases/users on a **Protected Environment** answers `409 confirmation_required` with the `protected_environment` warning until the request confirms it.
   - Creating passwordless **Cloud IAM users/service accounts** needs no extra confirmation.
3. **Leased background execution**: Cloud SQL calls and Secret Manager staging run outside DB transactions under a leased worker (`worker_lease_token`, `worker_lease_expires_at`). Each stage transition commits in its own short transaction fenced by the active lease token.
4. **Bounded request wait**:
   - Completed writes return `201` (create) or `200` (rotate/delete).
   - In-progress mutations return **`202 Accepted`** with `mutation.status === 'running'`.
   - Cutover approval gates and recovery-required mutations return `409 Conflict` with sanitized `mutation` metadata and `recoveryCode`.

## Prepared Maintenance Cutover for Password Rotation

Password rotation on a single PostgreSQL user can interrupt new connections between the Cloud SQL update and consumer reload. Soldeck requires an explicit `cutoverStrategy` (`managed_maintenance` or `manual_maintenance`) and `maintenanceAcknowledged: true` before mutating Cloud SQL:

1. **Preflight & candidate publication (zero SQL calls)**:
   - Stages the password in a mutation-scoped staging secret.
   - For `managed_maintenance`, verifies that the bound Managed Secret and consumers use numeric secret versions (rejecting `latest` or unpinned versions unless `manual_maintenance` is chosen).
   - Publishes the candidate numeric destination version to Secret Manager **before** changing Cloud SQL, while existing workloads remain pinned to the previous version.
   - Prepares and holds the exact linked structural rollout plan (`holdAfterPlan: true`), computing a SHA-256 `cutoverPlanDigest` over the plan, destination version, consumer snapshot, and protection tier.
2. **Explicit cutover approval (`action: "confirm_cutover"`)**:
   - You inspect the affected consumers and plan digest and approve cutover (with the Protected Environment confirmation if Protected).
   - Approval is bound to the mutation ID, plan digest, destination version, consumer snapshot, actor, and protection tier. Any drift before SQL submission invalidates approval and stops before calling Cloud SQL.
3. **SQL update & pre-approved rollout release**:
   - Immediately before entering `submitting`, Soldeck re-verifies that the candidate destination secret version is still `ENABLED` with matching payload bytes and that the saved OpenTofu plan bundle is valid, not abandoned, and matches current unlocked backend state (`plannedState`). Any mismatch invalidates approval without calling Cloud SQL.
   - After Cloud SQL succeeds, Soldeck immediately releases the already-approved rollout change without introducing a second Protected confirmation gate.
   - The database reservation and staging secret remain held until the rollout finishes applying (`succeeded`).
   - If the rollout fails, the mutation enters `CUTOVER_ROLLOUT_FAILED`; you can call `action: "retry_rollout"` without repeating the Cloud SQL password change. `retry_rollout` re-verifies the candidate destination secret (`ENABLED` + ownership + staged payload match when staging exists) and queues a fresh replacement plan that goes through normal Protected structural confirmation (never auto-approving a changed replacement diff on Protected Environments) while keeping the mutation reservation and staging secret held.
4. **Manual maintenance cutover (`manual_maintenance`)**:
   - After approved Cloud SQL rotation, the mutation pauses in `MANUAL_CUTOVER_REQUIRED` until you verify consumer cutover and records `action: "complete_manual_cutover"` with a `verificationNote`.
5. **Abandoned destination candidate cleanup safety**:
   - Soldeck records destination version provenance (`created_by_mutation` vs `adopted_existing`). Only versions demonstrably created by the failed/cancelled rotation, and not referenced by any `spec` or `applied_spec` (including numeric match, `latest`, or unpinned references) of any non-destroyed secret or workload in the same physical GCP project, are eligible for idempotent `disableDestinationSecretVersion`.
   - Adopted versions (`adopt_destination_version`), versions with unknown provenance, and actively referenced versions are **never** disabled; they are recorded as `retained`.
   - When eligible destination cleanup is scheduled (pre-SQL cancel, pre-SQL plan preparation failure, verified unsubmitted release, definitive SQL rejection, or failed `DONE` SQL operation), the database reservation remains held until cleanup disables the candidate or records a `retained` decision.

### `secretRollout` Values

| Value | Meaning |
|---|---|
| `queued` | A linked structural change (`rolloutChangeId`) is queued or applying to mount the numeric secret version. |
| `awaiting_confirmation` | A prepared structural plan (`rolloutChangeId`) is awaiting explicit approval before cutover or Protected rollout confirmation. |
| `manual_required` | Manual consumer cutover is required (`manual_maintenance` or unmanaged rollout). |
| `not_applicable` | No Secret Manager rollout applies. |

## Reconciliation (`POST /api/databases/[id]/mutations/[mutationId]/reconcile`)

Anyone signed in may invoke reconciliation; Google decides what the account may do in Cloud SQL. All guided recovery and cutover actions are available in the Database Manage sheet as well as the API.

### GCP Cloud Audit Log Prerequisites (`attach_provider_operation`)

Google Cloud SQL emits `cloudsql.databases.create`, `cloudsql.databases.delete`, `cloudsql.users.create`, `cloudsql.users.delete`, and `cloudsql.users.update` under **`protoPayload.serviceName="cloudsql.googleapis.com"`** as **`DATA_WRITE` Data Access Audit Logs** (`projects/<project>/logs/cloudaudit.googleapis.com%2Fdata_access`).

- **Enable Data Access Audit Logs:** In GCP IAM & Admin → Audit Logs, enable **`DATA_WRITE`** logging for **Cloud SQL (`cloudsql.googleapis.com`)** on the target project. Data Access logs are disabled by default on new GCP projects.
- **Permissions:** Your Google account needs private audit log read access (`logging.privateLogEntries.list`, in `roles/logging.privateLogViewer`) to verify `auditEvidence`.
- **Use the correlated start entry `insertId`:** Because Cloud SQL operations are long-running operations, completion entries may omit request body object fields. Supply the `insertId` of the correlated **start** audit log entry that carries both the operation correlation (`operation.id` or `protoPayload.response.name`) and structured target object fields.

### Recovery Codes & Operator Actions

- **`CUTOVER_APPROVAL_REQUIRED`**: Candidate secret and rollout plan are ready; Cloud SQL has not been modified. Approve via `{"action":"confirm_cutover","planDigest":"<64-char-hex-digest>","confirmation":"<env>"}` or cancel safely before SQL submission (`{"action":"cancel"}`).
- **`CUTOVER_ROLLOUT_FAILED`**: Cloud SQL succeeded, but workload rollout failed. Retry rollout without re-running Cloud SQL via `{"action":"retry_rollout"}` (verifies candidate secret and requires normal structural confirmation on Protected Environments).
- **`MANUAL_CUTOVER_REQUIRED`**: Cloud SQL succeeded under `manual_maintenance`. Confirm consumer cutover via `{"action":"complete_manual_cutover","verificationNote":"<note>","confirmation":"<env>"}`.
- **`SQL_SUBMISSION_UNKNOWN`**: Worker interrupted after entering `stage='submitting'` and before persisting a Cloud SQL operation handle.
  - **Attach verified operation** (`{"action":"attach_provider_operation","providerOperation":{"projectId":"...","operationName":"..."},"auditEvidence":{"logEntryId":"...","summary":"..."}}`): Soldeck verifies project, instance, operation type, required initiating principal (`operation.user`), a fixed bounded submission window (`submission_started_at` to `updated_at`), paginated candidate uniqueness, and live object state. **Password rotations, multi-candidate windows, and all pending (`PENDING` / `RUNNING`) operations require verified Cloud Audit Log `auditEvidence`.** Additionally, every non-rotation operation re-verifies live target database/user existence or absence after reaching `DONE` before advancing to `sql_succeeded` or publishing credentials.
  - **Release verified unsubmitted mutation** (`{"action":"release_unsubmitted","mutationConfirmation":"<mutationId>","evidenceRef":"...","explanation":"...","auditCoverageVerified":true,"executorStoppedVerified":true,"confirmation":"<env>"}`): Claims exclusive recovery lease, paginates Cloud SQL operations to verify no matching/ambiguous operation occurred in the submission window, atomically records evidence and actor, cancels any held cutover plan, marks `failed` (`failureReason: "verified_unsubmitted"`), schedules safe destination cleanup when eligible, and cleans up staging secrets. Never resubmits automatically.
- **`PASSWORD_REENTRY_REQUIRED`**: Password-only request stopped before submission. Cancel (`{"action":"cancel"}`) or re-supply password (`{"action":"retry_with_password","password":"..."}`).
- **`SECRET_PUBLICATION_AMBIGUOUS`**: Secret Manager `addVersion` response was lost. Adopt a verified numeric version via `{"action":"adopt_destination_version","secretVersion":"<n>"}`. Soldeck verifies destination ownership labels, `ENABLED` state, and **constant-time byte equality (`timingSafeEqual`) against the staged password**, and marks provenance as `adopted_existing` so cleanup will never disable the adopted version.
- **`STAGING_SECRET_AMBIGUOUS`**: Multiple versions found on the staging secret before Cloud SQL submission. Cancel (`{"action":"cancel"}`) to clean up staged versions and release the lock.

## Structural Apply Recovery (`recovery_required`)

If an OpenTofu structural apply is interrupted after `apply_started` and before durable receipt verification, and refreshed remote state verification cannot prove the approved final state with zero remaining diff, the structural change transitions to `status='recovery_required'`. Generic failed-job reconciliation never converts `recovery_required` into an ordinary terminal failure and keeps the Environment locked until you complete audited recovery via `POST /api/changes/[id]/reconcile` (available in the Workspace Live Activity bar, Activity tab, and Database Manage sheet):

- **`reverify_and_resume`**: Verifies the saved plan bundle, backend lock, and remote state advancement, completes post-apply runtime IAM/SQL-user reconciliation without replaying `tofu apply`, and wakes any linked `CUTOVER_ROLLOUT_FAILED` database mutation.
- **`abandon_for_replan`**: Allowed when no apply receipt (`applied`, `sql_users_reconciled`, `complete`) exists, the backend is unlocked, and any `running` executor lease has expired (or the launch never moved past `pending`). Works even when saved plan bundle files are missing/corrupt or the Environment's protection tier changed. Writes a durable `abandoned` tombstone, marks the structural change and target resource `failed` (preserving `applied_spec` without claiming live provider health), and allows creating a replacement plan or calling `retry_rollout`.

## Temporary Cloud Storage Transfer IAM Grants & PITR Clones

- `db_export` / `db_import` require uniform bucket-level access and use unique conditional IAM bindings per transfer grant UUID with retryable revocation.
- `db_clone` supports strict nanosecond-precision UTC RFC3339 `pointInTime` recovery with provider-reported recovery window bounds (`recoveryWindow`) and durable handle polling across restarts.

## Deleting a Database: Final Backups (schema version 48)

Cloud SQL deletes an instance's automated and on-demand backups together with the instance, including backups taken from Soldeck. Soldeck therefore never deletes a Cloud SQL instance without an explicit decision about its data.

### The choice, and where it is enforced

- **`DELETE /api/environments/[id]/databases?resourceId=...`** requires a JSON body `{ "databaseNameConfirmation": "<instance name>", "backup": <choice> }`. `<choice>` is either `{ "mode": "final_backup", "retentionDays": 1-365, "keepExistingBackups": false|true }` or `{ "mode": "none" }`. There is no server default: a missing or wrong name returns `400 database_name_confirmation_required`, a missing choice returns `400 backup_choice_required`, and an invalid one returns `400 invalid_backup_choice`. Choosing `{ "mode": "none" }` also answers `409 confirmation_required` with the `skip_safety_step` warning until the request confirms it. The Protected Environment, copied-database and deletion-protection warnings apply as for any other change (`409 confirmation_required` until confirmed).
- **`POST /api/environments/[id]/teardown`** for an Environment that has Soldeck databases requires `{ "databaseBackup": <choice> }`; one choice covers every database of the Environment. Without it the request returns `400`. Every teardown also needs `"confirmOverrides": ["permanent_delete"]` (the teardown dialog sends it); without it the request returns `409 confirmation_required` and nothing starts.
- The confirmed choice is stored on the database row (`managed_resources.deletion_choice`, migration 048) with who confirmed it and when, and copied into the `structural_plan_requested` / `environment_teardown_requested` audit details. Any later edit of the database clears it.
- **Worker**: every path that deletes a Cloud SQL primary instance (a structural apply, a saved teardown plan, and the unsaved `tofu destroy` fallback) checks the stored choice at plan time and again at apply time. Without one the change fails with "Soldeck will not delete the Cloud SQL instance ... without a confirmed backup choice" and nothing is deleted. The preview shows one line per database, for example "A final backup of orders-db is kept for 30 days after deletion."

### How the worker deletes an instance

The google provider cannot request a final backup when deleting, so the worker deletes the primary instance itself through the Cloud SQL Admin API (`instances.delete` with `enableFinalBackup=true&finalBackupTtlDays=N`, or `enableFinalBackup=false` for "none"), after deleting read replicas of that instance. It waits for the operation, then re-plans: the refresh drops the deleted instance, the remainder of the plan must still fall within the approved plan, and only that remainder is applied.

- **Keep existing backups** sets `settings.retainBackupsOnDelete=true` on the instance first. Cloud SQL only accepts settings changes on a running instance, so for a stopped instance with this option the deletion is refused before anything is deleted.
- **If Cloud SQL refuses the final backup** (a final backup of a stopped instance does work: verified live on a stopped `db-f1-micro` Enterprise instance on 2026-12-05), the instance is not deleted and the change fails with the options: start the instance and try again, export the data first (`gcloud sql export sql INSTANCE gs://BUCKET/INSTANCE.sql.gz --database=DATABASE --project=PROJECT`), keep the instance, or delete without a final backup. Soldeck does not fall back to an on-demand backup, because on-demand backups are deleted with the instance and cannot be taken on a stopped instance.
- **Cost**: a kept backup is billed as Cloud SQL backup storage (roughly $0.08 per GB per month) until it expires or is deleted.

### Backups of deleted databases

Resources, Databases shows "Backups of deleted databases" for the connected project: every backup Cloud SQL kept after its instance was deleted (`instanceDeletionTime` set), with the instance name, when it was taken, when it expires, and its size.

- `GET /api/cloud-targets/[id]/deleted-database-backups` lists them, each with its restore command.
- `DELETE /api/cloud-targets/[id]/deleted-database-backups/[backupId]` needs the body `{ "instanceNameConfirmation": "<deleted instance name>" }`. A backup whose instance still exists asks first (`409 confirmation_required`, warning `in_use`) and is deleted once the request carries `"confirmOverrides": ["in_use"]`. Requests and results are audited as `retained_backup_delete_requested` and `retained_backup_delete`.
- Soldeck does not restore these backups. Restore into a new instance with:

  ```sh
  gcloud sql backups restore projects/PROJECT/backups/BACKUP_ID --restore-instance=NEW_INSTANCE_NAME --project=PROJECT
  ```

  The restored instance shows in Soldeck as Existing in GCP.
- These calls run as your Google account and need `cloudsql.backupRuns.list` and `cloudsql.backupRuns.delete` (both in `roles/cloudsql.admin`).
