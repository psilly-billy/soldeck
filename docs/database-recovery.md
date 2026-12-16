# Database changes that stop halfway: recovery reference

Reference for how Soldeck carries out Cloud SQL administration (logical databases, users, password rotation, deletion with a final backup) and how to recover one that was interrupted.

> **In short**
> - Database administration is saved step by step in Soldeck's database, so it resumes after a restart. Soldeck never holds a database connection or lock while it waits for Google Cloud.
> - A password rotation publishes the new secret version first, waits for your approval of the cutover, and only then changes Cloud SQL.
> - When Soldeck cannot tell whether Cloud SQL received a request, the change stops with a recovery code. The database page offers the actions below; nothing is sent again by itself.
> - Deleting a database always asks whether to keep a final backup, and the worker checks that choice again before it deletes anything.

Soldeck runs these changes, and the temporary Cloud Storage grants for imports and exports, with short PostgreSQL transactions and saved states. Everyday use is in [Databases](databases.md); this page is for when something stopped.

## How a database administration change runs

Every write to `/api/databases/[id]/logical-databases` or `/api/databases/[id]/users` is saved as a row of `database_admin_mutations` and runs in four steps:

1. **Short-transaction admission**: Soldeck checks that the database is in a project the signed-in account can reach, the Protected environment confirmation and secret ownership. It acquires environment locks in deterministic order plus the physical instance advisory lock (a PostgreSQL lock blocking concurrent changes to the same instance). It checks that no active operation, resource change, teardown or admin reservation conflicts. It then inserts the `database_admin_mutations` row with `status='running', stage='reserved'`, records the `requested` audit entry with the signed-in Google account as actor, and immediately releases the DB connection.
2. **Protected Environment warning**:
   - Creating a **built-in password user**, rotating passwords, or deleting databases or users on a **Protected Environment** returns `409 confirmation_required` with the `protected_environment` warning until you confirm it.
   - Creating passwordless **Cloud IAM users/service accounts** needs no extra confirmation.
3. **Leased background execution**: Cloud SQL calls and Secret Manager staging run outside DB transactions under a leased worker (a worker holding a timed lock using `worker_lease_token` and `worker_lease_expires_at`). Each stage transition commits in its own short transaction fenced by the active lease token.
4. **Bounded request wait**:
   - Completed writes return `201` (create) or `200` (rotate or delete).
   - In-progress changes return **`202 Accepted`** with `mutation.status === 'running'`.
   - Cutover approval gates and changes needing recovery return `409 Conflict` with sanitised `mutation` metadata and `recoveryCode`.

## Password rotation and the cutover

Rotating the password on a single PostgreSQL user can break new connections between the Cloud SQL password update and the moment workloads reload the new secret. Before changing Cloud SQL, Soldeck requires an explicit `cutoverStrategy` (`managed_maintenance` or `manual_maintenance`) and `maintenanceAcknowledged: true`. Cutover (switching workloads to the new password) runs in these stages:

1. **Preflight & candidate publication (zero SQL calls)**:
   - Soldeck stages the new password in a change-scoped staging secret.
   - For `managed_maintenance`, it verifies that the bound managed secret (a secret created by Soldeck) and its consumers use numeric secret versions. It rejects `latest` or unpinned versions unless you choose `manual_maintenance`.
   - It publishes the candidate numeric destination version to Secret Manager **before** changing Cloud SQL, while existing workloads remain pinned to the previous version.
   - It prepares and holds the exact linked resource rollout plan (`holdAfterPlan: true`), and computes a SHA-256 `cutoverPlanDigest` over the plan, destination version, consumer snapshot and protection tier.
2. **Explicit cutover approval (`action: "confirm_cutover"`)**:
   - You review the affected consumers and plan digest, then approve the cutover (including Protected environment confirmation if the environment is Protected).
   - That approval is bound to the mutation ID, plan digest, destination version, consumer snapshot, actor and protection tier. Any drift before SQL submission invalidates the approval and stops before calling Cloud SQL.
3. **SQL update & pre-approved rollout release**:
   - Right before entering `submitting`, Soldeck checks again that the candidate destination secret version is still `ENABLED` with matching payload bytes. It also checks that the saved OpenTofu plan bundle is valid, not abandoned, and still matches the current unlocked backend state (`plannedState`). Any mismatch invalidates approval without calling Cloud SQL.
   - After Cloud SQL succeeds, Soldeck immediately releases the already-approved rollout change without adding a second Protected confirmation gate.
   - The database reservation and staging secret stay held until the rollout finishes applying (`succeeded`).
   - If the rollout fails, the mutation enters `CUTOVER_ROLLOUT_FAILED`. You can call `action: "retry_rollout"` without repeating the Cloud SQL password change. `retry_rollout` re-verifies the candidate destination secret (`ENABLED`, ownership, and a staged payload match if staging still exists). It then queues a fresh replacement plan that goes through normal Protected confirmation (never auto-approving a changed replacement diff on Protected environments) while keeping the reservation and staging secret held.
4. **Manual maintenance cutover (`manual_maintenance`)**:
   - After an approved Cloud SQL rotation, the mutation pauses in `MANUAL_CUTOVER_REQUIRED`. Once you verify that consumers have switched over, record `action: "complete_manual_cutover"` with a `verificationNote`.
5. **Abandoned destination candidate cleanup safety**:
   - Soldeck tracks each destination version's provenance (where it came from: `created_by_mutation` vs `adopted_existing`). A candidate version is eligible for idempotent `disableDestinationSecretVersion` only if it was demonstrably created by the failed or cancelled rotation. It also must not be referenced by any `spec` or `applied_spec` (numeric matches, `latest` or unpinned references) of any non-destroyed secret or workload in the same physical GCP project.
   - Adopted versions (`adopt_destination_version`), versions with unknown provenance, and actively referenced versions are **never** disabled. Soldeck marks them as `retained`.
   - Eligible destination cleanup can be scheduled after a pre-SQL cancel, pre-SQL plan preparation failure, verified unsubmitted release, definitive SQL rejection, or failed `DONE` SQL operation. In all of these cases, the database reservation stays held until cleanup disables the candidate or records a `retained` decision.

### Secret rollout values

| `secretRollout` value | Meaning |
|---|---|
| `queued` | A linked resource change (`rolloutChangeId`) is queued or applying to mount the numeric secret version. |
| `awaiting_confirmation` | A prepared plan (`rolloutChangeId`) is waiting for explicit approval before cutover or Protected rollout confirmation. |
| `manual_required` | Manual consumer cutover is required (`manual_maintenance` or unmanaged rollout). |
| `not_applicable` | No Secret Manager rollout applies. |

## Recovering a change

Recovery actions are on the database page and at `POST /api/databases/[id]/mutations/[mutationId]/reconcile`. As everywhere in Soldeck there is no role check of its own: Google Cloud decides what your account may do in Cloud SQL.

### Audit logs needed to attach an operation

Google Cloud SQL writes `cloudsql.databases.create`, `cloudsql.databases.delete`, `cloudsql.users.create`, `cloudsql.users.delete` and `cloudsql.users.update` under **`protoPayload.serviceName="cloudsql.googleapis.com"`** as **`DATA_WRITE` Data Access Audit Logs** (`projects/<project>/logs/cloudaudit.googleapis.com%2Fdata_access`).

- **Enable Data Access Audit Logs:** In GCP IAM & Admin → Audit Logs, enable **`DATA_WRITE`** logging for **Cloud SQL (`cloudsql.googleapis.com`)** on the target project. Data Access logs are off by default on new GCP projects.
- **Permissions:** Your Google account needs private audit log read access (`logging.privateLogEntries.list`, included in `roles/logging.privateLogViewer`) to verify `auditEvidence`.
- **Use the correlated start entry `insertId`:** Cloud SQL operations are long-running, so completion entries may omit request body object fields. Pass the `insertId` of the correlated **start** audit log entry, which holds both the operation correlation (`operation.id` or `protoPayload.response.name`) and the structured target object fields.

### Recovery codes and what to do

- **`CUTOVER_APPROVAL_REQUIRED`**: The candidate secret and rollout plan are ready, and Cloud SQL has not been changed yet. Approve with `{"action":"confirm_cutover","planDigest":"<64-char-hex-digest>","confirmation":"<env>"}`, or cancel safely before SQL submission with `{"action":"cancel"}`.
- **`CUTOVER_ROLLOUT_FAILED`**: Cloud SQL succeeded, but the workload rollout failed. Retry the rollout without re-running Cloud SQL using `{"action":"retry_rollout"}`. This re-verifies the candidate secret and requires normal confirmation on Protected environments.
- **`MANUAL_CUTOVER_REQUIRED`**: Cloud SQL succeeded under `manual_maintenance`. Confirm consumer cutover with `{"action":"complete_manual_cutover","verificationNote":"<note>","confirmation":"<env>"}`.
- **`SQL_SUBMISSION_UNKNOWN`**: The worker was interrupted after entering `stage='submitting'` and before saving a Cloud SQL operation handle. You have two options:
  - **Attach verified operation** (`{"action":"attach_provider_operation","providerOperation":{"projectId":"...","operationName":"..."},"auditEvidence":{"logEntryId":"...","summary":"..."}}`): Soldeck verifies the project, instance, operation type, initiating principal (`operation.user`), a fixed bounded submission window (`submission_started_at` to `updated_at`), paginated candidate uniqueness, and live object state. **Password rotations, multi-candidate windows, and all pending (`PENDING` / `RUNNING`) operations require verified Cloud Audit Log `auditEvidence`.** Every non-rotation operation also re-checks live target database or user existence or absence after reaching `DONE`, before advancing to `sql_succeeded` or publishing credentials.
  - **Release verified unsubmitted mutation** (`{"action":"release_unsubmitted","mutationConfirmation":"<mutationId>","evidenceRef":"...","explanation":"...","auditCoverageVerified":true,"executorStoppedVerified":true,"confirmation":"<env>"}`): Claims an exclusive recovery lease and pages through Cloud SQL operations to confirm no matching or ambiguous operation occurred in the submission window. It atomically saves the evidence and actor, cancels any held cutover plan, and marks the record `failed` (`failureReason: "verified_unsubmitted"`). It then schedules safe destination cleanup when eligible and cleans up staging secrets. It never resubmits automatically.
- **`PASSWORD_REENTRY_REQUIRED`**: A password-only request stopped before submission. Cancel with `{"action":"cancel"}` or supply the password again with `{"action":"retry_with_password","password":"..."}`.
- **`SECRET_PUBLICATION_AMBIGUOUS`**: The Secret Manager `addVersion` response was lost. Adopt a verified numeric version with `{"action":"adopt_destination_version","secretVersion":"<n>"}`. Soldeck checks the destination ownership labels, confirms the `ENABLED` state, verifies **constant-time byte equality (`timingSafeEqual`) against the staged password**, and marks provenance as `adopted_existing` so cleanup never disables it.
- **`STAGING_SECRET_AMBIGUOUS`**: Multiple versions exist on the staging secret before Cloud SQL submission. Cancel with `{"action":"cancel"}` to clean up staged versions and release the lock.
- **`GOOGLE_READ_BUSY`** (on a `failed` change, not a recovery): a read of Google Cloud the change needed before Cloud SQL (for a password rotation, the destination secret in Secret Manager) was still limited or unavailable (HTTP 429/503) after Soldeck's retries, so the change stopped without changing Cloud SQL. The change's `busyRead` says which read; the request that started it answered HTTP 503 with the same text. Staging secrets are cleaned up as for any failed change. Wait a minute, then start the change again.

## An interrupted apply

Suppose an OpenTofu apply is interrupted after `apply_started` and before durable receipt verification. If refreshing remote state cannot prove the approved final state with zero remaining diff, the change enters `status='recovery_required'`.

Generic failed-job reconciliation never turns `recovery_required` into an ordinary terminal failure. Instead, Soldeck keeps the environment locked until you complete audited recovery through `POST /api/changes/[id]/reconcile` (also available in the workspace Live Activity bar, the Activity tab and the database page):

- **`reverify_and_resume`**: Verifies the saved plan bundle, backend lock and remote state advancement. It finishes post-apply runtime IAM and SQL-user reconciliation without replaying `tofu apply`, and wakes any linked `CUTOVER_ROLLOUT_FAILED` database mutation.
- **`abandon_for_replan`**: Allowed when no apply receipt (`applied`, `sql_users_reconciled`, `complete`) exists, the backend is unlocked, and any `running` executor lease has expired (or the launch never moved past `pending`). This works even if saved plan bundle files are missing or corrupt, or if the environment's protection tier changed. It writes a durable `abandoned` tombstone (a permanent marker that the apply was abandoned) and marks the change and target resource `failed`, keeping `applied_spec` without claiming live provider health. You can then create a replacement plan or call `retry_rollout`.

## Imports, exports and point-in-time clones

- `db_export` and `db_import` require uniform bucket-level access (one permission setting for the whole bucket, no per-file access lists). They create a unique conditional IAM binding per transfer grant UUID and revoke it with retries afterwards.
- `db_clone` supports point-in-time recovery (PITR) with strict nanosecond-precision UTC `pointInTime` timestamps (RFC 3339 format, for example `2026-12-05T10:15:00.000000000Z`), provider-reported recovery window bounds (`recoveryWindow`) and durable handle polling across restarts.

## Deleting a database: the final backup

When you delete a Cloud SQL instance, Google Cloud also deletes its automated and on-demand backups, including backups taken through Soldeck. For that reason, Soldeck never deletes a Cloud SQL instance without an explicit decision about its backups.

### Where the choice is checked

- **`DELETE /api/environments/[id]/databases?resourceId=...`** requires a JSON body: `{ "databaseNameConfirmation": "<instance name>", "backup": <choice> }`. Here `<choice>` is either `{ "mode": "final_backup", "retentionDays": 1-365, "keepExistingBackups": false|true }` or `{ "mode": "none" }`. There is no server default:
  - A missing or wrong name returns `400 database_name_confirmation_required`.
  - A missing choice returns `400 backup_choice_required`.
  - An invalid choice returns `400 invalid_backup_choice`.
  - Choosing `{ "mode": "none" }` returns `409 confirmation_required` with the `skip_safety_step` warning until confirmed.
  - Protected environment, copied-database and deletion-protection warnings apply as with any other change (`409 confirmation_required` until confirmed).
- **`POST /api/environments/[id]/teardown`** requires `{ "databaseBackup": <choice> }` when an environment contains Soldeck databases. One choice applies to every database in that environment, and omitting it returns `400`. Every teardown also requires `"confirmOverrides": ["permanent_delete"]` (sent by the teardown dialog); without it, the API returns `409 confirmation_required` and starts nothing.
- Soldeck stores the confirmed choice on the database row (`managed_resources.deletion_choice`, migration 048) with who confirmed it and when. It also copies the choice into the `structural_plan_requested` or `environment_teardown_requested` audit details. Any later edit to the database clears the stored choice.
- **Worker**: Every code path that deletes a Cloud SQL primary instance (a normal apply, a saved teardown plan, and the unsaved `tofu destroy` fallback) verifies the stored choice both at plan time and at apply time. If no choice is stored, the change fails with "Soldeck will not delete the Cloud SQL instance ... without a confirmed backup choice" and nothing is deleted. The preview shows one line per database, such as "A final backup of orders-db is kept for 30 days after deletion."

### How the worker deletes an instance

The OpenTofu Google provider cannot request a final backup during deletion. Instead, after deleting any read replicas of the instance, the worker deletes the primary instance directly through the Cloud SQL Admin API (`instances.delete` with `enableFinalBackup=true&finalBackupTtlDays=N`, or `enableFinalBackup=false` for "none"). It waits for the operation to finish, then re-plans: the refresh drops the deleted instance, the remaining diff must still stay within the approved plan, and Soldeck applies only that remainder.

- **Keep existing backups** first sets `settings.retainBackupsOnDelete=true` on the instance. Cloud SQL allows settings changes only on a running instance, so Soldeck refuses this option on a stopped instance before deleting anything.
- **If Cloud SQL refuses the final backup**, the instance is not deleted. (A final backup on a stopped instance does work, verified live on a stopped `db-f1-micro` Enterprise instance on 2026-12-05.) The change fails and lists your options: start the instance and try again, export the data first (`gcloud sql export sql INSTANCE gs://BUCKET/INSTANCE.sql.gz --database=DATABASE --project=PROJECT`), keep the instance, or delete without a final backup. Soldeck never falls back to an on-demand backup, because Cloud SQL deletes on-demand backups with the instance and cannot take them on a stopped instance.
- **Cost**: A kept backup is billed as Cloud SQL backup storage (roughly $0.08 per GB per month) until it expires or you delete it.

### Backups of deleted databases

Under Resources → Databases, Soldeck shows "Backups of deleted databases" for the connected project. It lists every backup Cloud SQL kept after an instance was deleted (`instanceDeletionTime` set), along with the instance name, creation time, expiry time and size.

- `GET /api/cloud-targets/[id]/deleted-database-backups` lists these backups along with each backup's restore command.
- `DELETE /api/cloud-targets/[id]/deleted-database-backups/[backupId]` requires the body `{ "instanceNameConfirmation": "<deleted instance name>" }`. If the instance still exists, Soldeck returns `409 confirmation_required` with warning `in_use` (the instance still exists) and deletes only after the request includes `"confirmOverrides": ["in_use"]`. Requests and results are audited as `retained_backup_delete_requested` and `retained_backup_delete`.
- Soldeck does not restore deleted-instance backups directly. Restore one into a new instance with:

  ```sh
  gcloud sql backups restore projects/PROJECT/backups/BACKUP_ID --restore-instance=NEW_INSTANCE_NAME --project=PROJECT
  ```

  The restored instance appears in Soldeck as Existing in GCP (an external resource found in the project that Soldeck did not create).
- These calls run as your Google account and require `cloudsql.backupRuns.list` and `cloudsql.backupRuns.delete` (both included in `roles/cloudsql.admin`).

## Related pages

- [Databases](databases.md): creating, connecting, backing up and deleting databases.
- [A change that stopped in the middle](fix-changes.md#a-change-that-stopped-in-the-middle): a change to resources that stopped while it was applied.
- [Database replicas](database-replicas.md): read replicas and promotion.
