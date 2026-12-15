import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { INSTALL_CONFLICT_CODE, recordsCopyHoldText } from '../packages/core/src/install-identity';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src';
import { environmentInstallConflict, installIdentitySummary } from '../packages/db/src/install-identity';
import {
  answerOtherCopyStopped, OTHER_COPY_STOPPED_ACTION, RECORDS_COPY_REPLACED_ACTION, replaceRecordsCopyWithDatabase,
} from '../packages/db/src/records-copy-answers';
import { ensureStructuralQueue, managedResources, runStructuralWorker, STRUCTURAL_CHANGE_QUEUE } from '../packages/db/src/managed-resources';
import { firstChangeAfterRecords } from '../packages/db/src/records-rebuild';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

type Harness = Awaited<ReturnType<typeof createHarness>>;

const org = DEFAULT_ORGANIZATION_ID;
const OTHER_INSTANCE = '5a5a5a5a-1111-4222-8333-444444444444';
const service = (name: string) => ({
  name, port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 1,
  ingress: 'private', computeDriver: 'cloud_run',
});

async function newTarget(harness: Harness, suffix: string) {
  const projectId = `rh-${suffix}-${randomUUID().slice(0, 6)}`;
  return harness.targets.register({ projectId, displayName: projectId, defaultRegion: 'us-central1' });
}

async function environmentIn(harness: Harness, cloudTargetId: string, name: string) {
  const store = applications(harness.pool, org);
  const app = await store.createApplication({ name: `App ${name} ${randomUUID().slice(0, 6)}` });
  return store.createEnvironment(app.id, { name: 'dev', cloudTargetId, protectionTier: 'standard' });
}

async function hold(harness: Harness, environmentId: string, problem: Record<string, unknown>) {
  await harness.pool.query(`INSERT INTO environment_records_copies (organization_id, environment_id, problem)
    VALUES ($1, $2, $3::jsonb)
    ON CONFLICT (organization_id, environment_id) DO UPDATE SET problem = EXCLUDED.problem`,
  [org, environmentId, JSON.stringify(problem)]);
}

const newer = (generation: string) => ({ code: 'copy_newer_than_database', bucketGeneration: generation,
  bucketWrittenAt: '2026-05-01T00:00:00.000Z' });
const runningCopy = { code: 'another_running_copy', otherInstanceId: OTHER_INSTANCE, seenAt: '2026-05-01T00:00:00.000Z', object: 'install.json' };

describe('records-copy holds', () => {
  let harness: Harness;
  let visible: string;
  let hidden: string;
  const tofu = new FakeOpenTofuExecutionAdapter();

  beforeAll(async () => {
    harness = await createHarness();
    await ensureStructuralQueue(harness.boss);
    visible = (await newTarget(harness, 'seen')).id;
    hidden = (await newTarget(harness, 'hidden')).id;
  });
  afterAll(async () => {
    await harness?.boss.offWork(STRUCTURAL_CHANGE_QUEUE, { wait: true }).catch(() => {});
    await harness?.close();
  });

  test('a copy newer than this database refuses every change, and no confirmation lets one through', async () => {
    const environment = await environmentIn(harness, visible, 'newer');
    await hold(harness, environment.id, newer('17'));
    const managed = managedResources(harness.pool, harness.boss, org);
    const refusal = { code: INSTALL_CONFLICT_CODE, message: recordsCopyHoldText('records_copy_newer', '') };
    await expect(managed.upsertService(environment.id, service('api'))).rejects.toMatchObject(refusal);
    await expect(managed.upsertService(environment.id, service('api'), new Set(['copied_database']))).rejects.toMatchObject(refusal);
    expect(await environmentInstallConflict(harness.pool, org, environment.id)).toMatchObject({ kind: 'records_copy_newer' });
  });

  test('a change already queued is refused by the worker once a hold appears', async () => {
    const environment = await environmentIn(harness, visible, 'queued');
    const managed = managedResources(harness.pool, harness.boss, org);
    const { change } = await managed.upsertService(environment.id, service('queued'));
    await hold(harness, environment.id, runningCopy);
    await runStructuralWorker(harness.pool, harness.boss, tofu);
    await expect.poll(async () => (await harness.pool.query(
      'SELECT status, error_message FROM structural_changes WHERE id = $1', [change.id])).rows[0], { timeout: WAIT_TIME_MS, interval: 200 })
      .toEqual({ status: 'failed', error_message: recordsCopyHoldText('another_running_copy', OTHER_INSTANCE) });
    await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE, { wait: true });
  });

  test('the summary shows holds only for projects the account reaches', async () => {
    const seen = await environmentIn(harness, visible, 'summary-seen');
    const unseen = await environmentIn(harness, hidden, 'summary-hidden');
    await hold(harness, seen.id, newer('21'));
    await hold(harness, unseen.id, newer('22'));
    const summary = await installIdentitySummary(harness.pool, org, [hidden], 'reader@example.test');
    const ids = (summary.recordsCopyHolds ?? []).map(entry => entry.environmentId);
    expect(ids).toContain(seen.id);
    expect(ids).not.toContain(unseen.id);
    const everyone = await installIdentitySummary(harness.pool, org, [], 'owner@example.test');
    expect((everyone.recordsCopyHolds ?? []).map(entry => entry.environmentId)).toEqual(expect.arrayContaining([seen.id, unseen.id]));
  });

  test('replacing the copy with this database: hidden and missing answer alike, the generation and the name must match', async () => {
    const environment = await environmentIn(harness, visible, 'replace');
    const unseen = await environmentIn(harness, hidden, 'replace-hidden');
    await hold(harness, environment.id, newer('31'));
    await hold(harness, unseen.id, newer('32'));
    const actor = { organizationId: org, actor: 'owner@example.test', hiddenCloudTargetIds: [hidden] };
    const body = { bucketGeneration: '31', confirmation: 'dev' };
    await expect(replaceRecordsCopyWithDatabase(harness.pool, actor, unseen.id, { ...body, bucketGeneration: '32' }))
      .rejects.toMatchObject({ status: 404, message: 'Environment not found.' });
    await expect(replaceRecordsCopyWithDatabase(harness.pool, actor, randomUUID(), body))
      .rejects.toMatchObject({ status: 404, message: 'Environment not found.' });
    await expect(replaceRecordsCopyWithDatabase(harness.pool, actor, environment.id, { ...body, bucketGeneration: '30' }))
      .rejects.toMatchObject({ status: 409 });
    await expect(replaceRecordsCopyWithDatabase(harness.pool, actor, environment.id, { ...body, confirmation: 'prod' }))
      .rejects.toThrow(/Type the environment's name/);
    expect(await environmentInstallConflict(harness.pool, org, environment.id)).toMatchObject({ kind: 'records_copy_newer' });

    await replaceRecordsCopyWithDatabase(harness.pool, actor, environment.id, body);
    expect(await environmentInstallConflict(harness.pool, org, environment.id)).toBeNull();
    // What was made since this database's backup is in no record now: the next change waits for review.
    expect(await firstChangeAfterRecords(harness.pool, org, environment.id)).toBe('replaced');
    expect((await harness.pool.query('SELECT accepted_generation FROM environment_records_copies WHERE environment_id = $1',
      [environment.id])).rows[0].accepted_generation).toBe('31');
    const { rows } = await harness.pool.query('SELECT actor, details FROM audit_log WHERE environment_id = $1 AND action = $2',
      [environment.id, RECORDS_COPY_REPLACED_ACTION]);
    expect(rows).toEqual([expect.objectContaining({ actor: 'owner@example.test',
      details: expect.objectContaining({ bucketGeneration: '31', environmentName: 'dev' }) })]);
    // Nothing to decide any more.
    await expect(replaceRecordsCopyWithDatabase(harness.pool, actor, environment.id, body)).rejects.toMatchObject({ status: 409 });
    // The hidden environment's hold is untouched.
    expect(await environmentInstallConflict(harness.pool, org, unseen.id)).toMatchObject({ kind: 'records_copy_newer' });
    await harness.pool.query('UPDATE environment_records_copies SET problem = NULL WHERE environment_id = $1', [unseen.id]);
  });

  test('"the other copy is stopped" clears every running-copy hold of the install and tells each project', async () => {
    await harness.pool.query("UPDATE environment_records_copies SET problem = NULL WHERE problem->>'code' = 'another_running_copy'");
    const actor = { organizationId: org, actor: 'owner@example.test', hiddenCloudTargetIds: [hidden] };
    await expect(answerOtherCopyStopped(harness.pool, actor)).rejects.toMatchObject({ status: 409 });

    const unseen = await environmentIn(harness, hidden, 'stopped-hidden');
    await hold(harness, unseen.id, runningCopy);
    // A hold only in a project the account cannot reach is nothing it can answer.
    await expect(answerOtherCopyStopped(harness.pool, actor)).rejects.toMatchObject({ status: 409 });

    const seen = await environmentIn(harness, visible, 'stopped-seen');
    await hold(harness, seen.id, runningCopy);
    const before = (await harness.pool.query('SELECT clock_timestamp() AS now')).rows[0].now as Date;
    await answerOtherCopyStopped(harness.pool, actor);
    expect(await environmentInstallConflict(harness.pool, org, seen.id)).toBeNull();
    expect(await environmentInstallConflict(harness.pool, org, unseen.id)).toBeNull();
    const stoppedAt = (await harness.pool.query('SELECT others_stopped_at FROM soldeck_install_instance')).rows[0].others_stopped_at as Date;
    expect(stoppedAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
    const { rows } = await harness.pool.query(`SELECT cloud_target_id::text AS target, details FROM audit_log
      WHERE action = $1 ORDER BY cloud_target_id`, [OTHER_COPY_STOPPED_ACTION]);
    const byTarget = new Map(rows.map(row => [row.target as string, row.details as Record<string, unknown>]));
    expect(byTarget.get(visible)).toMatchObject({ environmentCount: 1, otherInstanceIds: [OTHER_INSTANCE] });
    expect(byTarget.get(visible)).not.toHaveProperty('answeredWhileHiddenFromActor');
    expect(byTarget.get(hidden)).toMatchObject({ environmentCount: 1, answeredWhileHiddenFromActor: true });
  });
});
