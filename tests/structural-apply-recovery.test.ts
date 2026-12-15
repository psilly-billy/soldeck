import { expect, test, vi } from 'vitest';
import { ArtifactConflictError, artifactJson } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import {
  openApplyJournal, readBackendStateVersion, verifyInterruptedApply, type ApplyCheckpoint, type TofuPlanView,
} from '../packages/gcp/src/structural-apply-recovery';

const backend = 'soldeck/org/env';
const backendState = backend + '/default.tfstate';
const backendLock = backend + '/default.tflock';
const planPrefix = 'soldeck-artifacts/plans/org/env/project/plan';
const liveResource = {
  mode: 'managed', address: 'service.live', type: 'service', values: { id: 'new-id', name: 'approved' },
};
const state = { values: { root_module: { resources: [liveResource] } } };
const approved: TofuPlanView = {
  format_version: '1.2', planned_values: state.values, resource_changes: [{
    address: 'service.old', mode: 'managed', type: 'service', change: { actions: ['delete'] },
  }],
};
const started: ApplyCheckpoint = {
  phase: 'apply_started', changeId: 'change', runId: 'old-executor', planDigest: 'a'.repeat(64),
  preApplyState: { lineage: 'lineage', serial: 4, generation: '1234' },
};

test('only one CAS winner can start the saved plan and stale journals cannot replace an applied receipt', async () => {
  const store = new InMemoryStructuralArtifactStore();
  const [first, second] = await Promise.all([
    openApplyJournal(store, planPrefix, 'plan', 'change'),
    openApplyJournal(store, planPrefix, 'plan', 'change'),
  ]);
  await first.write(started);
  await expect(second.write({ ...started, runId: 'different' })).rejects.toBeInstanceOf(ArtifactConflictError);
  const recovery = await openApplyJournal(store, planPrefix, 'plan', 'change');
  expect(recovery.checkpoint).toEqual(started);
  await first.write({ ...started, phase: 'applied' });
  await expect(recovery.write({ ...started, phase: 'apply_outcome_unknown', recoveryReason: 'stale' }))
    .rejects.toBeInstanceOf(ArtifactConflictError);
  expect((await openApplyJournal(store, planPrefix, 'plan', 'change')).checkpoint?.phase).toBe('applied');
});

test.each([
  { label: 'state did not advance', serial: 4, reason: /has not advanced/ },
  { label: 'different lineage', lineage: 'unrelated', reason: /has not advanced/ },
  { label: 'an active lock', locked: true, reason: /^The OpenTofu backend lock is held\. OpenTofu on an unknown computer took it for a command at an unknown time; its lock ID is \d+\. .*"Release the lock and check again"/ },
  { label: 'an unreadable lock', lockError: true, reason: /could not confirm afterwards/ },
  { label: 'remaining changes', remaining: true, reason: /could not confirm afterwards/ },
  { label: 'wrong refreshed identity', wrongIdentity: true, reason: /identities differ/ },
  { label: 'persisted deletion did not occur', retained: true, reason: /identities differ/ },
  { label: 'state changed during verification', changed: true, reason: /changed during verification/ },
  { label: 'the approved final state', reason: null },
])('interrupted apply verification with $label', async ({
  serial, lineage, locked, lockError, remaining, wrongIdentity, retained, changed, reason,
}) => {
  const store = new InMemoryStructuralArtifactStore((operation, key) =>
    lockError && operation === 'exists' && key === backendLock ? new Error('denied') : undefined);
  await store.putImmutable(backendState, artifactJson({ serial: serial ?? 5, lineage: lineage ?? 'lineage' }));
  if (locked) await store.putImmutable(backendLock, Buffer.from('active'));
  const verify = vi.fn(async () => {
    if (remaining) throw new Error('exit 2');
    if (changed) {
      const previous = await readBackendStateVersion(store, backend);
      await store.put(backendState, artifactJson({ serial: 6, lineage: 'lineage' }), previous!.generation);
    }
    const refreshedState = wrongIdentity ? {
      values: { root_module: { resources: [{ ...liveResource, values: { id: 'different', name: 'approved' } }] } },
    } : state;
    const persistedState = retained ? {
      values: { root_module: { resources: [liveResource, { ...liveResource, address: 'service.old' }] } },
    } : state;
    return { persistedState, refreshedState };
  });
  const result = await verifyInterruptedApply(store, backend, started, approved, verify);
  if (reason) expect(result).toMatch(reason);
  else expect(result).toBeNull();
  expect(verify).toHaveBeenCalledTimes(locked || lockError || serial === 4 || lineage ? 0 : 1);
});

test.each([
  { planDigest: null },
  { executorLeaseExpiresAt: '2026-02-30T12:00:00Z' },
  { executorLeaseExpiresAt: '2026-11-27' },
  { executorHeartbeatAt: 'unreadable' },
])('rejects a malformed apply checkpoint %#', async fields => {
  const store = new InMemoryStructuralArtifactStore();
  await store.putImmutable(planPrefix + '/apply.json', artifactJson({ ...started, ...fields }));
  await expect(openApplyJournal(store, planPrefix, 'plan', 'change')).rejects.toThrow('could not be read or validated');
});
