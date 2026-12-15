/**
 * The two answers to a records-copy hold (`recordsCopyHolds` in install-identity.ts): this
 * database's records replace a newer copy in the bucket, or the other running copy of this install
 * is stopped for good. Each is a confirmed decision with its own Activity entry.
 */
import type { Pool } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import { OTHER_COPY_STOPPED_LABEL, RECORDS_COPY_REPLACE_LABEL, type RecordsCopyHold } from '../../core/src/install-identity';
import { clickTime, installIdentitySummary, InstallTakeOverError, isUuidLike, recordsCopyHolds } from './install-identity';
import { hiddenTargetsOf } from './project-reach';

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
