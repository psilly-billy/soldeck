import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { GcpDay2OperationsAdapter } from '../packages/gcp/src/gcp-day2-operations-adapter';
import {
  CloudSqlSubmissionRejectedError, InvalidOperationError, OperationSubmissionUnknownError,
  type TemporaryBucketGrant,
} from '../packages/core/src/operations';
import { FakeDay2OperationsAdapter } from '../packages/core/src/fakes/operations';
import { DAY2_OPERATION_QUEUE, DEFAULT_ORGANIZATION_ID as org, day2Operations, runOperationsWorker } from '../packages/db/src/index';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

let harness: Awaited<ReturnType<typeof createHarness>>;
const actor = { actor: 'transfer-operator', organizationId: org } as const;
const port = new FakeDay2OperationsAdapter();
const service = () => day2Operations(harness.pool, harness.boss, actor);
const grant = (projectId: string): TemporaryBucketGrant => ({
  projectId, bucket: 'backups', member: 'serviceAccount:sql@example.com', role: 'roles/storage.objectCreator',
});

beforeAll(async () => {
  harness = await createHarness();
  await runOperationsWorker(harness.pool, harness.boss, port);
});
afterAll(async () => { await harness?.close(); });

async function request(suffix: string) {
  const projectId = 'transfer-iam-' + suffix;
  const target = await harness.targets.register({ projectId, displayName: suffix, defaultRegion: 'europe-west1' });
  const id = randomUUID();
  await harness.pool.query(`INSERT INTO external_resources (organization_id,id,cloud_target_id,resource_type,native_name,region)
    VALUES ($1,$2,$3,'database','main','europe-west1')`, [org, id, target.id]);
  return service().requestDatabaseOperation('db_export', 'external', id, {
    gsUri: 'gs://backups/main.sql', databaseName: 'main', fileType: 'SQL',
  });
}

function stubTransfer(submission: 'succeeded' | 'failed' | 'rejected' | 'preparation' | 'unknown' = 'succeeded') {
  return vi.spyOn(port, 'executeDatabaseOperation').mockImplementationOnce(async (input, context) => {
    await context.runCloudSqlStep('primary', {
      prepare: async () => {
        await context.ensureTemporaryBucketGrant(grant(input.projectId));
        if (submission === 'preparation') throw new InvalidOperationError('Preparation failed.');
      },
      submit: async () => {
        const { rows: [row] } = await harness.pool.query(
          'SELECT state FROM operation_transfer_grants WHERE operation_id=$1', [input.operationId]);
        expect(row?.state).toBe('active');
        if (submission === 'rejected') throw new CloudSqlSubmissionRejectedError('Rejected');
        if (submission === 'unknown') throw new OperationSubmissionUnknownError('Unknown');
        if (submission === 'failed') port.snapshots.set(input.operationId, {
          status: 'DONE', handle: { projectId: input.projectId, operationName: input.operationId },
          errors: [{ code: 'FAILED', message: 'Provider failure' }],
        });
        return { projectId: input.projectId, operationName: input.operationId };
      },
    });
    return { logs: [] };
  });
}

test.each(['succeeded', 'failed', 'rejected', 'preparation'] as const)(
  'persists owned grant before IAM and cleans up after %s',
  async outcome => {
    stubTransfer(outcome);
    const ensure = vi.spyOn(port, 'ensureOwnedBucketTransferGrant').mockImplementationOnce(async (_grant, title, expression) => {
      expect(title).toMatch(/^soldeck-transfer-[0-9a-f-]+$/);
      expect(expression).toBe('resource.name.startsWith("projects/_/buckets/backups")');
      const { rows } = await harness.pool.query(
        'SELECT state,condition_expression FROM operation_transfer_grants WHERE condition_title=$1', [title]);
      expect(rows).toEqual([{ state: 'applying', condition_expression: expression }]);
    });
    const remove = vi.spyOn(port, 'removeOwnedBucketTransferGrant');
    try {
      const op = await request(outcome);
      await vi.waitFor(async () => {
        expect(await service().getOperation(op.id)).toMatchObject({
          status: outcome === 'succeeded' ? 'succeeded' : 'failed',
          transferIamCleanup: { status: 'complete', pendingGrantCount: 0, nextAttemptAt: null },
        });
      }, { timeout: WAIT_TIME_MS });
      expect(ensure).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledExactlyOnceWith(...ensure.mock.calls[0]);
    } finally {
      ensure.mockRestore();
      remove.mockRestore();
    }
  },
  12_000,
);

test('rejects buckets without uniform access and preserves a pre-existing unconditional grant', async () => {
  const inspect = vi.spyOn(port, 'inspectBucketTransferGrant');
  const ensure = vi.spyOn(port, 'ensureOwnedBucketTransferGrant');
  const remove = vi.spyOn(port, 'removeOwnedBucketTransferGrant');
  try {
    inspect.mockResolvedValueOnce({ hasUnconditionalGrant: true, uniformBucketLevelAccess: false });
    stubTransfer();
    const unsupported = await request('unsupported');
    await vi.waitFor(async () => expect(await service().getOperation(unsupported.id)).toMatchObject({
      status: 'failed', errorMessage: expect.stringContaining('uniform bucket-level access'),
    }), { timeout: WAIT_TIME_MS });

    inspect.mockResolvedValueOnce({ hasUnconditionalGrant: true, uniformBucketLevelAccess: true });
    stubTransfer();
    const existing = await request('existing');
    await vi.waitFor(async () => expect(await service().getOperation(existing.id)).toMatchObject({
      status: 'succeeded', transferIamCleanup: { status: 'not_required' },
    }), { timeout: WAIT_TIME_MS });
    const { rows } = await harness.pool.query('SELECT added_by_soldeck,state FROM operation_transfer_grants WHERE operation_id=$1', [existing.id]);
    expect(rows).toEqual([{ added_by_soldeck: false, state: 'active' }]);
    expect(ensure).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  } finally {
    inspect.mockRestore();
    ensure.mockRestore();
    remove.mockRestore();
  }
});

test('a terminal operation retries failed cleanup on worker startup while unknown submission keeps its grant', async () => {
  const remove = vi.spyOn(port, 'removeOwnedBucketTransferGrant').mockRejectedValueOnce(new Error('IAM denied'));
  try {
    stubTransfer();
    const terminal = await request('retry');
    await vi.waitFor(async () => expect(await service().getOperation(terminal.id)).toMatchObject({
      status: 'succeeded', transferIamCleanup: { status: 'failed', pendingGrantCount: 1, nextAttemptAt: expect.any(String) },
    }), { timeout: WAIT_TIME_MS });

    stubTransfer('unknown');
    const unknown = await request('unknown');
    await vi.waitFor(async () => expect(await service().getOperation(unknown.id)).toMatchObject({
      status: 'running', reconciliation: { state: 'submission_unknown' }, transferIamCleanup: { status: 'pending' },
    }), { timeout: WAIT_TIME_MS });
    await harness.pool.query('UPDATE operation_transfer_grants SET next_attempt_at=NULL WHERE operation_id=$1', [terminal.id]);
    const restarted = new FakeDay2OperationsAdapter();
    const retry = vi.spyOn(restarted, 'removeOwnedBucketTransferGrant');
    await harness.boss.offWork(DAY2_OPERATION_QUEUE);
    await harness.boss.offWork('day2-operation-reconciliation');
    await runOperationsWorker(harness.pool, harness.boss, restarted);
    expect(await service().getOperation(terminal.id)).toMatchObject({
      status: 'succeeded', transferIamCleanup: { status: 'complete' },
    });
    expect(await service().getOperation(unknown.id)).toMatchObject({ transferIamCleanup: { status: 'pending' } });
    expect(retry).toHaveBeenCalledExactlyOnceWith(...remove.mock.calls[0]);
  } finally {
    remove.mockRestore();
  }
});

test('the Storage adapter removes only the exact owned conditional membership', async () => {
  const unconditional = { role: 'roles/storage.objectCreator', members: ['serviceAccount:sql@example.com'] };
  const otherCondition = {
    ...unconditional, condition: { title: 'different-title', expression: 'true' },
  };
  let etag = 1;
  let policy = { etag: String(etag), version: 3, bindings: [unconditional, otherCondition] };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (init?.method === 'PUT') {
      const next = JSON.parse(String(init.body)) as typeof policy;
      if (next.etag !== policy.etag) return Response.json({}, { status: 412 });
      expect(next.version).toBe(3);
      policy = { ...next, etag: String(++etag) };
    } else expect(url).toContain('optionsRequestedPolicyVersion=3');
    return Response.json(policy);
  };
  const adapter = new GcpDay2OperationsAdapter({ fetchImpl, accessToken: 'runtime' });
  const g = grant('transfer-iam-policy');
  const expression = 'resource.name.startsWith("projects/_/buckets/backups")';
  await Promise.all([
    adapter.ensureOwnedBucketTransferGrant(g, 'soldeck-transfer-first', expression),
    adapter.ensureOwnedBucketTransferGrant(g, 'soldeck-transfer-second', expression),
  ]);
  await adapter.removeOwnedBucketTransferGrant(g, 'soldeck-transfer-first', expression);
  expect(policy.bindings).toEqual([unconditional, otherCondition, {
    ...unconditional, condition: { title: 'soldeck-transfer-second', expression },
  }]);
  await adapter.removeOwnedBucketTransferGrant(g, 'soldeck-transfer-second', expression);
  expect(policy.bindings).toEqual([unconditional, otherCondition]);
});
