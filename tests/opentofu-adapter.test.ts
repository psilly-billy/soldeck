import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { iamUserGrantSql } from '../packages/core/src/database-admin';
import { secretEnvVarName } from '../packages/core/src/managed-extras';
import {
  StructuralApplyOutcomeUnknownError, StructuralApplyReconciliationError, StructuralRecoveryConflictError,
  type OpenTofuEnvironment, type PlannedResource, type StructuralRecoveryCommand,
} from '../packages/core/src/managed-resources';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import {
  apisTurnedOnNote,
  checkRequiredGcpApis,
  fetchGoogleApi,
  inspectExternalDatabase,
  readDatabaseDiskSize,
  requiredApisForResources,
} from '../apps/worker/src/opentofu-google-apis';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import { parseOpenTofuPlan } from '../apps/worker/src/opentofu-plan-checks';

import { artifactDigest, artifactJson, readArtifact, structuralPlanKey } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import type { DesiredRuntimeSqlUser, RuntimeSqlUserPort } from '../packages/gcp/src/runtime-sql-user-reconciler';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile }));

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-1', resourceId: 'api',
};

const resources: PlannedResource[] = [
  { id: 'api', resourceType: 'service', spec: {
    name: 'public-api', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 5,
    ingress: 'public', computeDriver: 'cloud_run',
  } },
  { id: 'job', resourceType: 'job', spec: {
    name: 'cleanup', cpuPreset: '2', memoryPreset: '1Gi', command: ['/bin/sh'], args: ['-c', 'exit 0'],
    schedule: '0 3 * * *', computeDriver: 'cloud_run',
  } },
  { id: 'db', resourceType: 'database', spec: {
    name: 'postgres', postgresVersion: 'POSTGRES_16', tierPreset: 'small', storageGb: 20,
    privateNetworking: true, boundWorkloads: ['public-api'],
  } },
  { id: 'secret', resourceType: 'secret', spec: {
    name: 'config', hasValue: true, version: '7', boundWorkloads: ['public-api'],
  } },
  { id: 'bucket', resourceType: 'bucket', spec: {
    name: 'example-assets', storageClass: 'NEARLINE', boundWorkloads: ['cleanup'],
  } },
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function events(...messages: unknown[]) {
  return messages.map(message => JSON.stringify(message)).join('\r\n');
}

function change(action: string, id: string, type: string) {
  return { type: 'planned_change', change: {
    action, resource: { resource_key: id, resource_type: type, resource_name: 'resources' },
  } };
}

function showPlan() {
  return JSON.stringify({
    format_version: '1.2',
    planned_values: { root_module: { resources: [{
      address: 'google_sql_database_instance.databases["db"]', mode: 'managed',
      type: 'google_sql_database_instance', values: { name: 'postgres', settings: [{ disk_size: 20 }] },
    }] } },
  });
}

const noChanges = { type: 'change_summary', changes: { add: 0, change: 0, remove: 0 } };

const abandon: StructuralRecoveryCommand = {
  actor: 'admin@example.test',
  request: {
    action: 'abandon_for_replan', evidenceRef: 'incident-17', explanation: 'Inspected the backend state.',
    backendLockConfirmedFree: true, acceptsReplanResponsibility: true,
  },
};
const resume: StructuralRecoveryCommand = { actor: abandon.actor, request: { action: 'reverify_and_resume' } };
const backend = 'soldeck/org-1/env-1';
const backendState = backend + '/default.tfstate';
const backendLock = backend + '/default.tflock';

async function withRecoveryBundle(
  test: (fixture: Awaited<ReturnType<typeof recoveryBundle>>) => Promise<void>,
  initialSerial?: number,
) {
  const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
  try {
    await test(await recoveryBundle(root, initialSerial));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function recoveryBundle(root: string, initialSerial?: number) {
  const store = new InMemoryStructuralArtifactStore();
  if (initialSerial !== undefined) {
    await store.putImmutable(backendState, artifactJson({ lineage: 'original', serial: initialSerial }));
  }
  const approved = JSON.parse(showPlan());
  const stateView = { format_version: '1.2', values: approved.planned_values };
  const verification = vi.fn(async () => events(noChanges));
  const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string; signal?: AbortSignal }) => {
    if (args[0] === 'plan' && args.includes('-out=verify.tfplan')) return verification();
    if (args[0] === 'plan') {
      await writeFile(join(cwd, 'approved.tfplan'), 'binary plan');
      return events(noChanges);
    }
    if (args[0] === 'show') {
      if (args[2] === 'verify.tfplan') return JSON.stringify({ ...approved, prior_state: stateView });
      if (!args[2]) return JSON.stringify(stateView);
      return showPlan();
    }
    if (args[0] === 'apply') throw new Error('Recovery must not replay apply.');
    return '';
  });
  const reconcileRuntimeIam = vi.fn(async () => {});
  let createdUser: DesiredRuntimeSqlUser | undefined;
  const runtimeSqlUserPort = {
    list: vi.fn(async () => createdUser ? [createdUser] : []),
    pending: vi.fn(async () => []),
    create: vi.fn(async (user: DesiredRuntimeSqlUser) => {
      createdUser = user;
      return { name: 'sql-user-operation', status: 'DONE' };
    }),
    operation: vi.fn(async () => ({ name: 'sql-user-operation', status: 'DONE' })),
  } satisfies RuntimeSqlUserPort;
  const options = { stateBucket: 'state', artifactStore: store, workDirectory: root, execute,
    accessToken: async () => 'token', reconcileRuntimeIam, runtimeSqlUserPort };
  const adapter = new GcpOpenTofuStructuralAdapter(options);
  const { planRef } = await adapter.planEnvironment(environment, resources.map(resource =>
    resource.resourceType === 'database' ? { ...resource, spec: { ...resource.spec, iamAuthEnabled: true } } : resource));

  const prefix = structuralPlanKey(environment, planRef);
  const key = prefix + '/apply.json';
  const manifest = (await readArtifact(store, prefix + '/manifest.json'))!;
  const checkpoint = {
    phase: 'apply_outcome_unknown', recoveryReason: 'partial provider result', executorStatus: 'finished',
    changeId: environment.changeId, runId: 'executor', planDigest: artifactDigest(manifest.bytes),
    preApplyState: { lineage: 'original', serial: 2, generation: '1' },
  };
  async function setState(serial: number) {
    const previous = await readArtifact(store, backendState);
    await store.put(backendState, artifactJson({ lineage: 'original', serial }), previous?.generation ?? '0');
  }
  execute.mockClear();
  return {
    store, adapter, options, planRef, prefix, key, checkpoint, execute, verification,
    reconcileRuntimeIam, runtimeSqlUserPort, setState,
  };
}

async function rewritePlannedState(
  fixture: Awaited<ReturnType<typeof recoveryBundle>>, metadataState: unknown, manifestState: unknown,
) {
  const { store, prefix } = fixture;
  const metadataKey = prefix + '/plan.json';
  const manifestKey = prefix + '/manifest.json';
  const metadata = (await readArtifact(store, metadataKey))!;
  const manifest = (await readArtifact(store, manifestKey))!;
  const bytes = artifactJson({ ...JSON.parse(metadata.bytes.toString()), plannedState: metadataState });
  await store.put(metadataKey, bytes, metadata.generation);
  const value = JSON.parse(manifest.bytes.toString());
  value.files['plan.json'] = artifactDigest(bytes);
  const updated = artifactJson({ ...value, plannedState: manifestState });
  await store.put(manifestKey, updated, manifest.generation);
  return artifactDigest(updated);
}

describe('saved plan backend state', () => {
  it('records the live state in both bundle files and rejects a generation-only rewrite', () =>
    withRecoveryBundle(async ({ adapter, planRef, prefix, store, setState, execute, key }) => {
      for (const file of ['plan.json', 'manifest.json']) {
        expect(JSON.parse((await readArtifact(store, prefix + '/' + file))!.bytes.toString()).plannedState)
          .toEqual({ lineage: 'original', serial: 2, generation: expect.any(String) });
      }
      await expect(adapter.verifyPlanBundle(environment, planRef)).resolves.toBeUndefined();
      await setState(2);
      await expect(adapter.verifyPlanBundle(environment, planRef)).rejects.toThrow('backend state changed');
      await expect(adapter.applyEnvironment(environment, planRef)).rejects.toThrow('Re-plan');
      expect(await readArtifact(store, key)).toBeNull();
      expect(execute).not.toHaveBeenCalled();
    }, 2));

  it.each(['new state', 'backend lock'])('rejects a previously empty backend with %s', failure =>
    withRecoveryBundle(async ({ adapter, planRef, store, setState, execute, key }) => {
      if (failure === 'new state') await setState(1);
      else await store.putImmutable(backendLock, Buffer.from('locked'));
      const reason = failure === 'new state' ? 'backend state changed' : 'lock is held';
      await expect(adapter.verifyPlanBundle(environment, planRef)).rejects.toThrow(reason);
      await expect(adapter.applyEnvironment(environment, planRef)).rejects.toThrow(reason);
      expect(await readArtifact(store, key)).toBeNull();
      expect(execute).not.toHaveBeenCalled();
    }));

  it.each([
    { metadata: null, manifest: undefined },
    { metadata: null, manifest: { lineage: 'original', serial: 2, generation: '1' } },
    { metadata: { lineage: 'original', serial: -1, generation: '1' },
      manifest: { lineage: 'original', serial: -1, generation: '1' } },
  ])('rejects invalid or inconsistent planned state %#', ({ metadata, manifest }) => withRecoveryBundle(async fixture => {
    const { adapter, planRef, execute } = fixture;
    await rewritePlannedState(fixture, metadata, manifest);
    await expect(adapter.verifyPlanBundle(environment, planRef)).rejects.toThrow('metadata is incomplete or invalid');
    await expect(adapter.applyEnvironment(environment, planRef)).rejects.toThrow('metadata is incomplete or invalid');
    expect(execute).not.toHaveBeenCalled();
  }));

  it('requires a new plan for a legacy bundle but can reverify its existing receipt', () => withRecoveryBundle(async fixture => {
    const { adapter, planRef, store, key, checkpoint, execute, setState } = fixture;
    const planDigest = await rewritePlannedState(fixture, undefined, undefined);
    await expect(adapter.verifyPlanBundle(environment, planRef)).rejects.toThrow('does not record its backend state');
    await expect(adapter.applyEnvironment(environment, planRef)).rejects.toThrow('Re-plan');
    expect(execute).not.toHaveBeenCalled();
    await store.putImmutable(key, artifactJson({ ...checkpoint, planDigest }));
    await setState(3);
    await expect(adapter.reconcileEnvironment(environment, planRef, resume)).resolves.toMatchObject({ outcome: 'resumed' });
    expect(execute.mock.calls.filter(([args]) => args[0] === 'apply')).toHaveLength(0);
  }));

  it('withholds a plan if backend state changes during planning', () =>
    withRecoveryBundle(async ({ adapter, execute, setState, store, prefix }) => {
      const implementation = execute.getMockImplementation()!;
      execute.mockImplementation(async (args, options) => {
        if (args[0] === 'show') await setState(3);
        return implementation(args, options);
      });
      await expect(adapter.planEnvironment(environment, resources)).rejects.toThrow('backend state changed');
      const originalBundle = await store.list(prefix + '/');
      expect(await store.list(prefix.slice(0, prefix.lastIndexOf('/') + 1))).toEqual(originalBundle);
    }, 2));
});

describe('audited structural recovery', () => {
  it('verifies a complete bundle without invoking OpenTofu', () => withRecoveryBundle(async ({ adapter, planRef, execute }) => {
    await expect(adapter.verifyPlanBundle(environment, planRef)).resolves.toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  }));

  it('rejects a bundle from a different scope or bucket', () => withRecoveryBundle(async ({ adapter, options, planRef, execute }) => {
    await expect(adapter.verifyPlanBundle({ ...environment, changeId: 'another' }, planRef)).rejects.toThrow('unavailable');
    const otherBucket = new GcpOpenTofuStructuralAdapter({ ...options, stateBucket: 'other' });
    // A plan saved before the project's state moved to another bucket asks to plan again instead of crashing.
    await expect(otherBucket.verifyPlanBundle(environment, planRef)).rejects.toThrow('Plan the change again');
    expect(execute).not.toHaveBeenCalled();
  }));

  it('rejects an unavailable bundle file without invoking OpenTofu', () => withRecoveryBundle(async fixture => {
    const { store, adapter, planRef, prefix, execute } = fixture;
    const get = store.get.bind(store);
    vi.spyOn(store, 'get').mockImplementation(key => key === prefix + '/approved.tfplan' ?
      Promise.resolve({ kind: 'not_found' }) : get(key));
    await expect(adapter.verifyPlanBundle(environment, planRef)).rejects.toThrow('integrity');
    expect(execute).not.toHaveBeenCalled();
  }));

  it('retires a partial plan without a zero-diff check and rejects subsequent use', () => withRecoveryBundle(async fixture => {
    const { store, adapter, planRef, key, checkpoint, execute, setState } = fixture;
    await store.putImmutable(key, artifactJson(checkpoint));
    await setState(3);
    const result = await adapter.reconcileEnvironment(environment, planRef, abandon);
    expect(result).toMatchObject({ outcome: 'abandoned', state: { lineage: 'original', serial: 3 } });
    expect(JSON.parse((await readArtifact(store, key))!.bytes.toString())).toMatchObject({
      phase: 'abandoned', abandonment: { actor: abandon.actor, evidenceRef: 'incident-17', state: result.state },
    });
    await expect(adapter.reconcileEnvironment(environment, planRef, abandon)).resolves.toEqual(result);
    await expect(adapter.verifyPlanBundle(environment, planRef)).rejects.toThrow('abandoned');
    await expect(adapter.applyEnvironment(environment, planRef)).rejects.toThrow('abandoned');
    expect(execute).not.toHaveBeenCalled();
  }));

  it.each(['pending', 'running'])('fences an executor paused at the %s receipt', phase => withRecoveryBundle(async fixture => {
    const { store, adapter, planRef, key, execute, reconcileRuntimeIam } = fixture;
    const time = vi.spyOn(Date, 'now');
    let markRecorded!: () => void;
    let releaseExecutor!: () => void;
    const recorded = new Promise<void>(resolve => { markRecorded = resolve; });
    const released = new Promise<void>(resolve => { releaseExecutor = resolve; });
    const put = store.put.bind(store);
    vi.spyOn(store, 'put').mockImplementation(async (path, bytes, generation) => {
      const result = await put(path, bytes, generation);
      const receipt = path === key ? JSON.parse(bytes.toString()) : null;
      if (receipt?.phase === 'apply_started' && receipt.executorStatus === phase) {
        markRecorded();
        await released;
      }
      return result;
    });
    const apply = adapter.applyEnvironment(environment, planRef);
    const rejected = expect(apply).rejects.toThrow(phase === 'pending' ? 'Another run took over this change' : 'lease expired');
    try {
      await recorded;
      if (phase === 'running') {
        await expect(adapter.reconcileEnvironment(environment, planRef, abandon)).rejects.toThrow('live lease');
        const { executorLeaseExpiresAt } = JSON.parse((await readArtifact(store, key))!.bytes.toString());
        time.mockReturnValue(Date.parse(executorLeaseExpiresAt));
      }
      await expect(adapter.reconcileEnvironment(environment, planRef, abandon)).resolves.toMatchObject({ outcome: 'abandoned' });
    } finally {
      releaseExecutor();
      try {
        await rejected;
      } finally {
        time.mockRestore();
      }
    }
    expect(execute.mock.calls.filter(([args]) => args[0] === 'apply')).toHaveLength(0);
    expect(reconcileRuntimeIam).not.toHaveBeenCalled();
  }));

  it('cannot spawn after abandonment wins while the final CAS acknowledgement is delayed', () =>
    withRecoveryBundle(async ({ adapter, planRef, store, key, execute, reconcileRuntimeIam }) => {
      const time = vi.spyOn(Date, 'now');
      const finalWrite = deferred<string>();
      const release = deferred<void>();
      const put = store.put.bind(store);
      let runningWrites = 0;
      vi.spyOn(store, 'put').mockImplementation(async (path, bytes, generation) => {
        const result = await put(path, bytes, generation);
        const receipt = path === key ? JSON.parse(bytes.toString()) : null;
        if (receipt?.phase === 'apply_started' && receipt.executorStatus === 'running' && ++runningWrites === 2) {
          finalWrite.resolve(receipt.executorLeaseExpiresAt);
          await release.promise;
        }
        return result;
      });
      const apply = adapter.applyEnvironment(environment, planRef);
      const rejected = expect(apply).rejects.toThrow('lease expired');
      try {
        const expires = await finalWrite.promise;
        // Obsolete Cloud SQL IAM grants must NOT be revoked before OpenTofu apply succeeds.
        expect(reconcileRuntimeIam).not.toHaveBeenCalled();
        time.mockReturnValue(Date.parse(expires));
        await expect(adapter.reconcileEnvironment(environment, planRef, abandon))
          .resolves.toEqual({ outcome: 'abandoned', state: null });
      } finally {
        release.resolve();
        try {
          await rejected;
        } finally {
          time.mockRestore();
        }
      }
      expect(execute.mock.calls.filter(([args]) => args[0] === 'apply')).toHaveLength(0);
      expect(JSON.parse((await readArtifact(store, key))!.bytes.toString()).phase).toBe('abandoned');
    }));

  it('renews while apply runs and joins an in-flight heartbeat before recording success', () =>
    withRecoveryBundle(async ({ options, planRef, store, key, execute }) => {
      const childExit = deferred<string>();
      const heartbeatWritten = deferred<void>();
      const releaseHeartbeat = deferred<void>();
      const impl = execute.getMockImplementation()!;
      let writesAfterSpawn = 0;
      let spawned = false;
      let initialExpiry = '';
      execute.mockImplementation((args, execOptions) => {
        if (args[0] !== 'apply') return impl(args, execOptions);
        spawned = true;
        return childExit.promise;
      });
      const put = store.put.bind(store);
      vi.spyOn(store, 'put').mockImplementation(async (path, bytes, generation) => {
        const result = await put(path, bytes, generation);
        const receipt = path === key ? JSON.parse(bytes.toString()) : null;
        if (!spawned && receipt?.executorStatus === 'running') initialExpiry = receipt.executorLeaseExpiresAt;
        if (spawned && receipt?.phase === 'apply_started' && ++writesAfterSpawn === 1) {
          heartbeatWritten.resolve();
          await releaseHeartbeat.promise;
        }
        return result;
      });
      const adapter = new GcpOpenTofuStructuralAdapter({ ...options, executorHeartbeatIntervalMs: 25 });
      const apply = adapter.applyEnvironment(environment, planRef);
      try {
        await heartbeatWritten.promise;
        const renewed = JSON.parse((await readArtifact(store, key))!.bytes.toString());
        expect(Date.parse(renewed.executorLeaseExpiresAt)).toBeGreaterThan(Date.parse(initialExpiry));
        childExit.resolve('');
        await new Promise(resolve => setImmediate(resolve));
        expect(JSON.parse((await readArtifact(store, key))!.bytes.toString()).phase).toBe('apply_started');
      } finally {
        releaseHeartbeat.resolve();
        childExit.resolve('');
        await expect(apply).resolves.toEqual({ nativeName: 'public-api' });
      }
      expect(JSON.parse((await readArtifact(store, key))!.bytes.toString()).phase).toBe('complete');
    }));

  it('aborts a running child and records uncertainty when lease renewal fails', () =>
    withRecoveryBundle(async ({ options, planRef, store, key, execute }) => {
      const impl = execute.getMockImplementation()!;
      let signal: AbortSignal | undefined;
      execute.mockImplementation((args, execOptions) => {
        if (args[0] !== 'apply') return impl(args, execOptions);
        signal = execOptions.signal!;
        return new Promise(resolve => signal!.addEventListener('abort', () => resolve(''), { once: true }));
      });
      const put = store.put.bind(store);
      vi.spyOn(store, 'put').mockImplementation((path, bytes, generation) => {
        if (signal && path === key && JSON.parse(bytes.toString()).phase === 'apply_started') {
          return Promise.resolve({ kind: 'storage_error', error: new Error('heartbeat write failed') });
        }
        return put(path, bytes, generation);
      });
      const adapter = new GcpOpenTofuStructuralAdapter({ ...options, executorHeartbeatIntervalMs: 25 });
      await expect(adapter.applyEnvironment(environment, planRef)).rejects.toThrow('lease could not be renewed');
      expect(signal?.aborted).toBe(true);
      expect(JSON.parse((await readArtifact(store, key))!.bytes.toString())).toMatchObject({
        phase: 'apply_outcome_unknown', executorStatus: 'finished',
      });
    }));

  it('never revokes Cloud SQL IAM before apply succeeds when launch or apply fails and is abandoned', () =>
    withRecoveryBundle(async ({ adapter, planRef, store, key, execute, reconcileRuntimeIam }) => {
      const impl = execute.getMockImplementation()!;
      execute.mockImplementation(async (args, execOptions) => {
        if (args[0] === 'apply') throw new Error('OpenTofu apply failed before mutation');
        return impl(args, execOptions);
      });
      await expect(adapter.applyEnvironment(environment, planRef)).rejects.toMatchObject({
        recoveryReason: expect.stringContaining('OpenTofu apply failed before mutation'),
      });
      expect(reconcileRuntimeIam).not.toHaveBeenCalled();
      expect(JSON.parse((await readArtifact(store, key))!.bytes.toString())).toMatchObject({
        phase: 'apply_outcome_unknown', executorStatus: 'finished',
      });
      await expect(adapter.reconcileEnvironment(environment, planRef, abandon))
        .resolves.toEqual({ outcome: 'abandoned', state: null });
      expect(reconcileRuntimeIam).not.toHaveBeenCalled();
    }));

  it.each(['state', 'lock'])('rechecks backend %s after the running claim before the launch CAS without revoking IAM', failure =>
    withRecoveryBundle(async ({ adapter, planRef, store, key, execute, reconcileRuntimeIam, setState }) => {
      const put = store.put.bind(store);
      let injected = false;
      vi.spyOn(store, 'put').mockImplementation(async (path, bytes, generation) => {
        const result = await put(path, bytes, generation);
        const receipt = path === key ? JSON.parse(bytes.toString()) : null;
        if (!injected && receipt?.phase === 'apply_started' && receipt.executorStatus === 'running') {
          injected = true;
          if (failure === 'state') await setState(2);
          else await store.putImmutable(backendLock, Buffer.from('locked'));
        }
        return result;
      });
      await expect(adapter.applyEnvironment(environment, planRef))
        .rejects.toThrow(failure === 'state' ? 'backend state changed' : 'lock is held');
      expect(reconcileRuntimeIam).not.toHaveBeenCalled();
      expect(JSON.parse((await readArtifact(store, key))!.bytes.toString())).toMatchObject({
        phase: 'apply_outcome_unknown', executorStatus: 'finished',
      });
      expect(execute.mock.calls.filter(([args]) => args[0] === 'apply')).toHaveLength(0);
    }));

  it.each(['active lock', 'unreadable state', 'generation drift', 'journal CAS conflict', 'possible delayed launch'])(
    'refuses abandonment with %s', failure => withRecoveryBundle(async fixture => {
      const { store, adapter, planRef, key, checkpoint, execute, setState } = fixture;
      await store.putImmutable(key, artifactJson({
        ...checkpoint, executorStatus: failure === 'possible delayed launch' ? 'running' : 'finished',
      }));
      await setState(2);
      if (failure === 'active lock') await store.putImmutable(backendLock, Buffer.from('locked'));
      if (failure === 'unreadable state' || failure === 'generation drift') {
        const get = store.get.bind(store);
        let reads = 0;
        vi.spyOn(store, 'get').mockImplementation(async path => {
          if (path === backendState && failure === 'unreadable state') {
            return { kind: 'storage_error', error: new Error('cannot read state') };
          }
          const original = await get(path);
          if (path === backendState && ++reads === 1 && original.kind === 'ok') {
            await store.put(path, artifactJson({ lineage: 'original', serial: 3 }), original.value.generation);
          }
          return original;
        });
      }
      if (failure === 'journal CAS conflict') {
        const put = store.put.bind(store);
        vi.spyOn(store, 'put').mockImplementation((path, bytes, generation) => path === key ?
          Promise.resolve({ kind: 'conflict' }) : put(path, bytes, generation));
      }
      await expect(adapter.reconcileEnvironment(environment, planRef, abandon)).rejects.toBeInstanceOf(StructuralRecoveryConflictError);
      expect(JSON.parse((await readArtifact(store, key))!.bytes.toString()).phase).toBe('apply_outcome_unknown');
      expect(execute).not.toHaveBeenCalled();
    }),
  );

  it.each(['missing manifest', 'corrupt binary', 'unreadable manifest'])(
    'writes a generation-zero tombstone with %s and a changed protection tier', failure => withRecoveryBundle(async fixture => {
      const { adapter, planRef, prefix, store, key, execute } = fixture;
      const get = store.get.bind(store);
      const artifact = prefix + (failure === 'corrupt binary' ? '/approved.tfplan' : '/manifest.json');
      vi.spyOn(store, 'get').mockImplementation(path => {
        if (path !== artifact) return get(path);
        if (failure === 'missing manifest') return Promise.resolve({ kind: 'not_found' });
        if (failure === 'unreadable manifest') {
          return Promise.resolve({ kind: 'storage_error', error: new Error('denied') });
        }
        return Promise.resolve({ kind: 'ok', value: { bytes: Buffer.from('corrupt'), generation: '1' } });
      });
      const protectedEnvironment = { ...environment, protectionTier: 'protected' as const };
      const result = { outcome: 'abandoned', state: null };
      await expect(adapter.reconcileEnvironment(protectedEnvironment, planRef, abandon)).resolves.toEqual(result);
      expect(JSON.parse((await readArtifact(store, key))!.bytes.toString())).toMatchObject({ phase: 'abandoned', planDigest: null });
      await expect(adapter.reconcileEnvironment(protectedEnvironment, planRef, abandon)).resolves.toEqual(result);
      await expect(adapter.reconcileEnvironment(protectedEnvironment, planRef, { ...abandon, actor: 'another-admin' }))
        .rejects.toBeInstanceOf(StructuralRecoveryConflictError);
      await expect(adapter.verifyPlanBundle(environment, planRef)).rejects.toThrow('abandoned');
      expect(execute).not.toHaveBeenCalled();
    }),
  );

  it.each(['applied', 'sql_users_reconciled', 'complete', 'corrupt'])(
    'blocks abandonment with a %s journal despite a corrupt manifest', phase => withRecoveryBundle(async fixture => {
      const { adapter, planRef, key, checkpoint, store, prefix, execute } = fixture;
      const manifest = (await readArtifact(store, prefix + '/manifest.json'))!;
      await store.put(prefix + '/manifest.json', Buffer.from('{'), manifest.generation);
      await store.putImmutable(key, phase === 'corrupt' ? Buffer.from('{') : artifactJson({ ...checkpoint, phase }));
      await expect(adapter.reconcileEnvironment(environment, planRef, abandon))
        .rejects.toBeInstanceOf(StructuralRecoveryConflictError);
      expect(execute).not.toHaveBeenCalled();
    }),
  );

  it('blocks abandonment of a live executor even after state advances', () => withRecoveryBundle(async fixture => {
    const { adapter, planRef, key, checkpoint, store, setState, execute } = fixture;
    await store.putImmutable(key, artifactJson({
      ...checkpoint, phase: 'apply_started', executorStatus: 'running',
      executorLeaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
    }));
    await setState(3);
    await expect(adapter.reconcileEnvironment(environment, planRef, abandon)).rejects.toThrow('live lease');
    expect(execute).not.toHaveBeenCalled();
  }));

  it('requires a matching digest for reverification and allows abandonment despite a mismatch', () => withRecoveryBundle(async fixture => {
    const { store, adapter, planRef, key, checkpoint, execute } = fixture;
    await store.putImmutable(key, artifactJson({ ...checkpoint, planDigest: 'e'.repeat(64) }));
    await expect(adapter.reconcileEnvironment(environment, planRef, resume)).rejects.toThrow('different plan digest');
    await expect(adapter.reconcileEnvironment(environment, planRef, abandon)).resolves.toEqual({ outcome: 'abandoned', state: null });
    expect(execute).not.toHaveBeenCalled();
  }));

  it('reverifies, preserves post-apply progress on failure, and resumes without replay', () => withRecoveryBundle(async fixture => {
    const { adapter, store, planRef, key, checkpoint, execute, reconcileRuntimeIam, runtimeSqlUserPort, setState } = fixture;
    await store.putImmutable(key, artifactJson(checkpoint));
    await setState(3);
    reconcileRuntimeIam.mockRejectedValueOnce(new Error('IAM unavailable'));
    await expect(adapter.reconcileEnvironment(environment, planRef, resume)).rejects.toBeInstanceOf(StructuralApplyReconciliationError);
    expect(JSON.parse((await readArtifact(store, key))!.bytes.toString()).phase).toBe('sql_users_reconciled');
    await expect(adapter.reconcileEnvironment(environment, planRef, resume)).resolves.toMatchObject({
      outcome: 'resumed', nativeName: 'public-api', state: { lineage: 'original', serial: 3 },
    });
    expect(JSON.parse((await readArtifact(store, key))!.bytes.toString()).phase).toBe('complete');
    expect(reconcileRuntimeIam).toHaveBeenCalledTimes(2);
    expect(runtimeSqlUserPort.create).toHaveBeenCalledOnce();
    expect(runtimeSqlUserPort.create.mock.invocationCallOrder[0]).toBeLessThan(reconcileRuntimeIam.mock.invocationCallOrder[0]);
    expect(execute.mock.calls.filter(([args]) => args[0] === 'apply')).toHaveLength(0);
  }));

  it('rejects state drift during the verification plan without advancing the journal', () => withRecoveryBundle(async fixture => {
    const { adapter, store, planRef, key, checkpoint, execute, verification, setState } = fixture;
    await store.putImmutable(key, artifactJson(checkpoint));
    await setState(3);
    verification.mockImplementationOnce(async () => {
      await setState(4);
      return events(noChanges);
    });
    await expect(adapter.reconcileEnvironment(environment, planRef, resume)).rejects.toThrow('state changed during verification');
    expect(JSON.parse((await readArtifact(store, key))!.bytes.toString()).phase).toBe('apply_outcome_unknown');
    expect(execute.mock.calls.filter(([args]) => args[0] === 'apply')).toHaveLength(0);
  }));
});

describe('OpenTofu structural adapter', () => {
  it('maps all resource specs and ownership label inputs to tfvars', () => {
    expect(JSON.parse(JSON.stringify(buildOpenTofuVariables(environment, resources)))).toEqual({
      organization_id: 'org-1', environment_id: 'env-1', project_id: 'example-project', region: 'us-central1',
      services: { api: { name: 'public-api', port: 8080, cpu: '1', memory: '512Mi',
        min_instances: 0, max_instances: 5, ingress: 'public', allow_unauthenticated: false } },
      jobs: { job: { name: 'cleanup', cpu: '2', memory: '1Gi', command: ['/bin/sh'], args: ['-c', 'exit 0'],
        schedule: '0 3 * * *' } },
      databases: { db: { name: 'postgres', database_version: 'POSTGRES_16', tier: 'small',
        storage_gb: 20, bound_workloads: ['public-api'], read_replicas: [], deletion_protection: false } },
      secrets: { secret: { name: 'config', bound_workloads: ['public-api'], has_value: true, version: '7' } },
      buckets: { bucket: { name: 'example-assets', storage_class: 'NEARLINE', bound_workloads: ['cleanup'] } },
    });
  });

  it('passes Public (allUsers invoker) to OpenTofu only for a service whose spec asks for it', () => {
    const publicService = resources.map(resource => resource.resourceType === 'service'
      ? { ...resource, spec: { ...resource.spec, allowUnauthenticated: true } }
      : resource);
    expect(buildOpenTofuVariables(environment, publicService).services.api).toMatchObject({ ingress: 'public', allow_unauthenticated: true });
    // A spec stored before the flag existed is not Public.
    expect(buildOpenTofuVariables(environment, resources).services.api).toMatchObject({ allow_unauthenticated: false });
    expect(parseOpenTofuPlan([
      JSON.stringify({ type: 'planned_change', change: { action: 'create', resource: {
        addr: 'google_cloud_run_v2_service_iam_member.public_invoker["api"]', resource_type: 'google_cloud_run_v2_service_iam_member',
        resource_key: 'api', resource_name: 'public_invoker' } } }),
      JSON.stringify({ type: 'change_summary', changes: { add: 1, change: 0, remove: 0 } }),
    ].join('\n'), resources).planOutput).toBe('+ Create Public access (anyone on the internet, allUsers) for Service public-api\nPlan: 1 to add, 0 to change, 0 to destroy.');
  });

  it('maps explicitly configured Service concurrency and timeout into the approved plan variables', () => {
    const configured = resources.map(resource => resource.resourceType === 'service'
      ? { ...resource, spec: { ...resource.spec, maxConcurrency: 17, requestTimeoutSeconds: 45 } }
      : resource);
    expect(buildOpenTofuVariables(environment, configured).services.api).toMatchObject({
      max_concurrency: 17, request_timeout: '45s',
    });
    expect(buildOpenTofuVariables(environment, resources).services.api).not.toHaveProperty('max_concurrency');
  });

  it('requires re-planning when external SQL IAM facts change before structural apply', async () => {
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
    const id = 'e367b975-f1dc-459f-862b-c2a78c32973f';
    const identity = { id, projectId: environment.projectId, region: environment.region, instanceName: 'external' };
    const execution = { ...environment, externalDatabaseIdentities: [identity] };
    const resourcesWithExternal = resources.map(resource => resource.resourceType === 'service'
      ? { ...resource, spec: { ...resource.spec, externalDatabaseIds: [id] } } : resource);
    const details = {
      connectionName: `${identity.projectId}:${identity.region}:${identity.instanceName}`,
      region: identity.region, databaseVersion: 'POSTGRES_16',
      ipAddresses: [{ type: 'PRIMARY', ipAddress: '192.0.2.3' }],
    };
    const inspectExternalDatabase = vi.fn()
      .mockResolvedValueOnce(details)
      .mockResolvedValueOnce({ ...details, settings: { databaseFlags: [{ name: 'cloudsql.iam_authentication', value: 'on' }] } });
    const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
      if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), '');
      if (args[0] === 'plan') {
        await writeFile(join(cwd, args.find(arg => arg.startsWith('-out='))!.slice(5)), '');
        return JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 0, remove: 0 } });
      }
      return args[0] === 'show' ? showPlan() : '';
    });
    try {
      const adapter = new GcpOpenTofuStructuralAdapter({
        stateBucket: 'soldeck-state', artifactStore: new InMemoryStructuralArtifactStore(), workDirectory: root,
        accessToken: async () => 'test', execute, inspectExternalDatabase,
      });
      const { planRef } = await adapter.planEnvironment(execution, resourcesWithExternal);
      await expect(adapter.applyEnvironment(execution, planRef)).rejects.toThrow('External database bindings changed');
      expect(execute.mock.calls.flatMap(([args]) => args[0])).not.toContain('apply');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('binds an external MySQL instance with its own socket, port, IAM flag and user name', async () => {
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
    const id = 'e367b975-f1dc-459f-862b-c2a78c32973f';
    const identity = { id, projectId: environment.projectId, region: environment.region, instanceName: 'shop' };
    const execution = { ...environment, externalDatabaseIdentities: [identity] };
    const resourcesWithExternal = resources.map(resource => resource.resourceType === 'service'
      ? { ...resource, spec: { ...resource.spec, externalDatabaseIds: [id] } } : resource);
    const inspectExternalDatabase = vi.fn().mockResolvedValue({
      connectionName: `${identity.projectId}:${identity.region}:${identity.instanceName}`,
      region: identity.region, databaseVersion: 'MYSQL_8_0_31', ipAddresses: [{ type: 'PRIMARY', ipAddress: '192.0.2.3' }],
      // The PostgreSQL spelling on a MySQL instance is no IAM login.
      settings: { databaseFlags: [{ name: 'cloudsql_iam_authentication', value: 'on' }, { name: 'cloudsql.iam_authentication', value: 'off' }] },
    });
    let tfvars: { services: Record<string, { external_database_json: string; cloud_sql_instances: string[] }> } | undefined;
    const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
      if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), '');
      if (args[0] === 'plan') {
        tfvars = JSON.parse(await readFile(join(cwd, 'terraform.tfvars.json'), 'utf8'));
        await writeFile(join(cwd, args.find(arg => arg.startsWith('-out='))!.slice(5)), '');
        return JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 0, remove: 0 } });
      }
      return args[0] === 'show' ? showPlan() : '';
    });
    try {
      const adapter = new GcpOpenTofuStructuralAdapter({
        stateBucket: 'soldeck-state', artifactStore: new InMemoryStructuralArtifactStore(), workDirectory: root,
        accessToken: async () => 'test', execute, inspectExternalDatabase,
      });
      await adapter.planEnvironment(execution, resourcesWithExternal);
      expect(tfvars?.services.api.cloud_sql_instances).toEqual(['example-project:us-central1:shop']);
      expect(JSON.parse(tfvars!.services.api.external_database_json)).toEqual({ [id]: {
        connectionName: 'example-project:us-central1:shop', connectionMode: 'cloudsql_socket',
        socketPath: '/cloudsql/example-project:us-central1:shop', port: 3306,
        iamUsername: expect.stringMatching(/^sdw-[0-9a-f]{26}$/), engine: 'mysql',
      } });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('names the files counted now in each bucket the change deletes', async () => {
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
    const deleted = { address: 'google_storage_bucket.buckets["bucket"]', mode: 'managed', type: 'google_storage_bucket',
      name: 'buckets', index: 'bucket', change: { actions: ['delete'], before: { name: 'example-assets' }, after: null } };
    const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
      if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), '');
      if (args[0] === 'plan') {
        await writeFile(join(cwd, args.find(arg => arg.startsWith('-out='))!.slice(5)), '');
        return events(change('delete', 'bucket', 'google_storage_bucket'), { type: 'change_summary', changes: { add: 0, change: 0, remove: 1 } });
      }
      return args[0] === 'show' && args[2]
        ? JSON.stringify({ format_version: '1.2', planned_values: {}, resource_changes: [deleted] }) : args[0] === 'show' ? JSON.stringify({ format_version: '1.2', values: {} }) : '';
    });
    const countBucketFiles = vi.fn(async () => new Map([['example-assets', { count: 12, more: false }]]));
    try {
      const adapter = new GcpOpenTofuStructuralAdapter({
        stateBucket: 'soldeck-state', artifactStore: new InMemoryStructuralArtifactStore(), workDirectory: root,
        accessToken: async () => 'test', execute, countBucketFiles,
      });
      const kept: PlannedResource[] = [];
      const plan = await adapter.planEnvironment({ ...environment, resourceId: 'bucket', action: 'destroy' }, kept);
      expect(countBucketFiles).toHaveBeenCalledWith('example-project', 'test', ['example-assets']);
      expect(plan.planOutput).toContain('Bucket example-assets holds 12 files now, older versions included. '
        + 'Deleting it deletes them too, and Soldeck cannot bring them back. Soldeck counts them again when you approve this change.');

      // Files that could not be counted are named as such, never taken for none.
      countBucketFiles.mockResolvedValueOnce(new Map());
      expect((await adapter.planEnvironment({ ...environment, resourceId: 'bucket', action: 'destroy' }, kept)).planOutput)
        .toContain('Soldeck could not count the files in bucket example-assets now: every file in it is deleted with it.');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reports creates, updates, deletes and replacements from the JSON stream', () => {
    const plan = parseOpenTofuPlan(events(
      { type: 'version' },
      change('create', 'api', 'google_cloud_run_v2_service'),
      change('update', 'job', 'google_cloud_run_v2_job'),
      change('delete', 'db', 'google_sql_database_instance'),
      change('replace', 'bucket', 'google_storage_bucket'),
      change('no-op', 'secret', 'google_secret_manager_secret'),
      { type: 'change_summary', changes: { add: 2, change: 1, remove: 2 } },
    ), resources);
    expect(plan.diffSummary).toEqual({ toAdd: 2, toChange: 1, toDestroy: 2 });
    expect(plan.planOutput.split('\n')).toEqual([
      '+ Create Service public-api', '~ Update Job cleanup', '- Delete Database postgres',
      '-/+ Replace Bucket example-assets', 'Plan: 2 to add, 1 to change, 2 to destroy.',
    ]);
  });

  it('shows nameless supporting infrastructure without its count index', () => {
    const plan = parseOpenTofuPlan(events(
      { type: 'planned_change', change: { action: 'update', resource: { addr: 'google_compute_global_address.private_range[0]', resource_type: 'google_compute_global_address', resource_key: 0, resource_name: 'private_range' } } },
      { type: 'change_summary', changes: { add: 0, change: 1, remove: 0 } },
    ));
    expect(plan.planOutput.split('\n')[0]).toBe('~ Update Private service range');
  });

  it('reports no-op plans and rejects incomplete output', () => {
    expect(parseOpenTofuPlan(events(noChanges)).planOutput).toContain('No infrastructure changes.');
    expect(() => parseOpenTofuPlan(events({ type: 'version' }))).toThrow('did not return a plan summary');
  });

  it('isolates GCS state and applies the saved plan once across worker instances', async () => {
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
    let plannedVariables: string | undefined;
    const calls: { args: readonly string[]; cwd: string; env: Readonly<Record<string, string>> }[] = [];
    vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', 'must-not-be-used.json');
    vi.stubEnv('GOOGLE_CREDENTIALS', 'must-not-be-used');
    vi.stubEnv('TF_CLI_ARGS_apply', '-lock=false');
    try {
      const options = {
        stateBucket: 'soldeck-state', artifactStore: new InMemoryStructuralArtifactStore(),
        workDirectory: join(root, 'runs'),
        accessToken: vi.fn(async () => 'user-access-token'),
        describeCredentials: async () => ({ path: '/example/signed-in.json' }),
        execute: async (args: readonly string[], { cwd, env }: { cwd: string; env: Readonly<Record<string, string>> }) => {
          calls.push({ args, cwd, env });
          // The runner hands over only what Soldeck sets on purpose: the sign-in file for the records
          // bucket on every command, and the access token after init. Nothing of the worker's own environment.
          if (args[0] === 'init') {
            expect(env).toEqual({ GOOGLE_BACKEND_CREDENTIALS: '/example/signed-in.json' });
            expect(args).toContain('-backend-config=access_token=');
            await writeFile(join(cwd, '.terraform.lock.hcl'), 'pinned provider');
            return '';
          }
          expect(env).toEqual({ GOOGLE_BACKEND_CREDENTIALS: '/example/signed-in.json', GOOGLE_OAUTH_ACCESS_TOKEN: 'user-access-token' });
          if (args[0] === 'plan') {
            expect(args).toContain('-json');
            const variables = await readFile(join(cwd, 'terraform.tfvars.json'), 'utf8');
            plannedVariables ??= variables;
            const tfvars = JSON.parse(variables);
            expect(tfvars.services.api).toMatchObject({ name: 'public-api' });
            await writeFile(join(cwd, 'approved.tfplan'), 'exact saved plan');
            return events(noChanges);
          }
          if (args[0] === 'show' && args[2]) return showPlan();
          if (args[0] === 'apply') {
            expect(args).toContain('-auto-approve');
            expect(await readFile(join(cwd, 'terraform.tfvars.json'), 'utf8')).toBe(plannedVariables);
            expect(await readFile(join(cwd, 'approved.tfplan'), 'utf8')).toBe('exact saved plan');
          }
          if (args[0] === 'destroy') {
            expect(args).toContain('-auto-approve');
            const tfvars = JSON.parse(await readFile(join(cwd, 'terraform.tfvars.json'), 'utf8'));
            expect(tfvars.services).toEqual({});
          }
          return '';
        },
      };
      const adapter = new GcpOpenTofuStructuralAdapter(options);
      const { planRef } = await adapter.planEnvironment(environment, resources);
      const other = { ...environment, environmentId: 'env-2' };
      await adapter.planEnvironment(other, resources);
      await expect(adapter.applyEnvironment(other, planRef)).rejects.toThrow('unavailable for this change');
      await rm(root, { recursive: true, force: true });
      const anotherWorker = new GcpOpenTofuStructuralAdapter(options);
      const result = { nativeName: 'public-api' };
      await expect(anotherWorker.applyEnvironment(environment, planRef)).resolves.toEqual(result);
      await expect(adapter.applyEnvironment(environment, planRef)).resolves.toEqual(result);
      await expect(adapter.destroyEnvironment({
        ...other, teardownId: 'teardown-1', environmentName: 'staging', cloudTargetId: 'target-1',
        managedResources: [{ id: 'api', name: 'public-api', resourceType: 'service', spec: {} }],
      })).resolves.toMatchObject({ destroyedResourceIds: ['api'] });

      const init = calls.filter(call => call.args[0] === 'init');
      expect(init.map(call => call.args.find(arg => arg.includes('prefix=')))).toEqual([
        '-backend-config=prefix=soldeck/org-1/env-1', '-backend-config=prefix=soldeck/org-1/env-2',
        '-backend-config=prefix=soldeck/org-1/env-1', '-backend-config=prefix=soldeck/org-1/env-2',
      ]);
      expect(init.every(call => call.args.includes('-backend-config=bucket=soldeck-state'))).toBe(true);
      expect(new Set(init.map(call => call.cwd)).size).toBe(4);
      expect(calls.filter(call => call.args[0] === 'apply')).toHaveLength(1);
      // One token per run for Soldeck's own reads, plus a fresh one for every OpenTofu command after init,
      // so a long run never starts a command with a nearly expired token.
      expect(options.accessToken).toHaveBeenCalledTimes(4 + calls.filter(call => call.args[0] !== 'init').length);
      expect(options.accessToken).toHaveBeenCalledWith('example-project');
      await expect(readFile(join(init[0].cwd, 'terraform.tfvars.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('checkpoints a successful apply before IAM and retries IAM on a new worker', async () => {
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
    try {
      const reconcileIamUser = vi.fn()
        .mockRejectedValueOnce(new Error('IAM reconciliation failed'))
        .mockResolvedValue(undefined);
      let visible = false;
      const runtimeSqlUserPort = {
        list: vi.fn<RuntimeSqlUserPort['list']>(async user => visible ? [user] : []),
        create: vi.fn<RuntimeSqlUserPort['create']>(async () => {
          visible = true;
          return { name: 'operation', status: 'DONE' };
        }),
        pending: vi.fn(),
        operation: vi.fn(),
      };
      const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
        if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), 'pinned provider');
        if (args[0] === 'plan') {
          await writeFile(join(cwd, 'approved.tfplan'), 'saved plan');
          return events(noChanges);
        }
        return args[0] === 'show' ? showPlan() : '';
      });
      const options = {
        stateBucket: 'soldeck-state', artifactStore: new InMemoryStructuralArtifactStore(), workDirectory: join(root, 'runs'),
        accessToken: async () => 'mock-token', execute, reconcileIamUser, runtimeSqlUserPort,
      };
      const adapter = new GcpOpenTofuStructuralAdapter(options);
      const withIam = resources.map(resource => resource.resourceType === 'database'
        ? { ...resource, spec: { ...resource.spec, iamAuthEnabled: true } } : resource);
      const { planRef } = await adapter.planEnvironment(environment, withIam);
      await expect(adapter.applyEnvironment(environment, planRef)).rejects.toThrow('IAM reconciliation failed');
      const receipt = await readArtifact(options.artifactStore, structuralPlanKey(environment, planRef) + '/apply.json');
      expect(JSON.parse(receipt!.bytes.toString())).toMatchObject({ phase: 'sql_users_reconciled' });
      await rm(root, { recursive: true, force: true });
      await expect(new GcpOpenTofuStructuralAdapter(options).applyEnvironment(environment, planRef))
        .resolves.toEqual({ nativeName: 'public-api' });
      expect(execute.mock.calls.filter(([args]) => args[0] === 'apply')).toHaveLength(1);
      expect(runtimeSqlUserPort.create).toHaveBeenCalledTimes(1);
      expect(runtimeSqlUserPort.list).toHaveBeenCalledTimes(2);
      expect(reconcileIamUser).toHaveBeenCalledTimes(2);
      expect(reconcileIamUser.mock.calls[0]?.[0]).toEqual(environment);
      expect(reconcileIamUser.mock.calls[0]?.[1]).toEqual([expect.stringMatching(/^serviceAccount:sdw-/)]);
      expect(reconcileIamUser.mock.calls[1]?.[1]).toEqual(reconcileIamUser.mock.calls[0]?.[1]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('skips the receipt and IAM when apply fails', async () => {
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
    try {
      const reconcileIamUser = vi.fn();
      const options = {
        stateBucket: 'soldeck-state', artifactStore: new InMemoryStructuralArtifactStore(), workDirectory: join(root, 'runs'),
        accessToken: async () => 'mock-token', reconcileIamUser,
        execute: async (args: readonly string[], { cwd }: { cwd: string }) => {
          if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), 'pinned provider');
          if (args[0] === 'plan') {
            await writeFile(join(cwd, 'approved.tfplan'), 'saved plan');
            return events(noChanges);
          }
          if (args[0] === 'apply') throw new Error('apply failed');
          return args[0] === 'show' ? showPlan() : '';
        },
      };
      const adapter = new GcpOpenTofuStructuralAdapter(options);
      const { planRef } = await adapter.planEnvironment(environment, resources);
      await expect(adapter.applyEnvironment(environment, planRef)).rejects.toThrow('apply failed');
      const checkpoint = await readArtifact(options.artifactStore, structuralPlanKey(environment, planRef) + '/apply.json');
      expect(JSON.parse(checkpoint!.bytes.toString())).toMatchObject({ phase: 'apply_outcome_unknown' });
      expect(reconcileIamUser).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['before the CLI starts', 'after the CLI succeeds', 'after a partial apply'])(
    'handles worker replacement %s without replaying the approved binary', async crash => {
      const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
      let fault = true;
      const store = new InMemoryStructuralArtifactStore((op, key, bytes) =>
        fault && crash !== 'before the CLI starts' && op === 'put' && key.endsWith('/apply.json') &&
        JSON.parse(bytes!.toString()).phase === 'applied' ? new Error('lost receipt write') : undefined);
      if (crash === 'before the CLI starts') {
        const put = store.put.bind(store);
        vi.spyOn(store, 'put').mockImplementation(async (key, bytes, generation) => {
          const result = await put(key, bytes, generation);
          if (fault && key.endsWith('/apply.json') && JSON.parse(bytes.toString()).phase === 'apply_started') {
            return { kind: 'storage_error', error: new Error('lost start acknowledgement') };
          }
          return result;
        });
      }
      const backendState = 'soldeck/org-1/env-1/default.tfstate';
      await store.putImmutable(backendState, artifactJson({ lineage: 'same-lineage', serial: 2 }));
      const { planned_values: values } = JSON.parse(showPlan());
      const state = { format_version: '1.2', values };
      const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
        if (args[0] === 'plan' && args.includes('-out=verify.tfplan')) {
          // Soldeck holds the records lock for the command (taken without waiting), so OpenTofu takes none.
          expect(args).toContain('-lock=false');
          return events(noChanges);
        }
        if (args[0] === 'plan') {
          await writeFile(join(cwd, 'approved.tfplan'), 'binary plan');
          return events({ type: 'change_summary', changes: { add: 1, change: 0, remove: 0 } });
        }
        if (args[0] === 'apply') {
          const pre = await readArtifact(store, backendState);
          await store.put(backendState, artifactJson({ lineage: 'same-lineage', serial: 3 }), pre!.generation);
        }
        if (args[0] === 'show') {
          if (!args[2]) return JSON.stringify(state);
          // A fresh plan against Google Cloud: before the CLI started nothing was made (the database is still
          // to create); after a partial apply one setting is still to change.
          if (args[2] === 'verify.tfplan') {
            const left = crash === 'before the CLI starts' ? 'create' : crash === 'after a partial apply' ? 'update' : null;
            return JSON.stringify({ ...JSON.parse(showPlan()), prior_state: state, resource_changes: left ? [{
              address: 'google_sql_database_instance.databases["db"]', mode: 'managed', type: 'google_sql_database_instance',
              change: { actions: [left], before: left === 'create' ? null : { name: 'postgres' }, after: { name: 'postgres' } },
            }] : [] });
          }
          return showPlan();
        }
        return '';
      });
      const reconcileRuntimeIam = vi.fn(async () => {});
      const options = {
        stateBucket: 'state', artifactStore: store, workDirectory: root, execute,
        accessToken: async () => 'token', reconcileRuntimeIam,
      };
      try {
        const { planRef } = await new GcpOpenTofuStructuralAdapter(options).planEnvironment(environment, resources);
        await expect(new GcpOpenTofuStructuralAdapter(options).applyEnvironment(environment, planRef)).rejects.toThrow(
          crash === 'before the CLI starts' ? 'lost start acknowledgement' : 'durable receipt could not be written',
        );
        const key = structuralPlanKey(environment, planRef) + '/apply.json';
        expect(JSON.parse((await readArtifact(store, key))!.bytes.toString())).toMatchObject({
          phase: 'apply_started', runId: expect.any(String), planDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
          changeId: environment.changeId, preApplyState: { lineage: 'same-lineage', serial: 2 },
        });
        await rm(root, { recursive: true });
        fault = false;
        if (crash !== 'before the CLI starts') {
          const worker = new GcpOpenTofuStructuralAdapter(options);
          await expect(worker.applyEnvironment(environment, planRef)).rejects.toThrow('live lease');
          const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
          try {
            if (crash === 'after the CLI succeeds') {
              await expect(worker.applyEnvironment(environment, planRef)).resolves.toEqual({ nativeName: 'public-api' });
            } else {
              await expect(worker.applyEnvironment(environment, planRef)).rejects.toBeInstanceOf(StructuralApplyOutcomeUnknownError);
            }
          } finally {
            time.mockRestore();
          }
        }
        const resume = new GcpOpenTofuStructuralAdapter(options).applyEnvironment(environment, planRef);
        if (crash === 'after the CLI succeeds') {
          await expect(resume).resolves.toEqual({ nativeName: 'public-api' });
          expect(reconcileRuntimeIam).toHaveBeenCalledTimes(1);
          expect(JSON.parse((await readArtifact(store, key))!.bytes.toString()).phase).toBe('complete');
        } else {
          await expect(resume).rejects.toBeInstanceOf(StructuralApplyOutcomeUnknownError);
          await expect(new GcpOpenTofuStructuralAdapter(options).applyEnvironment(environment, planRef))
            .rejects.toMatchObject({ planRef, recoveryReason: expect.any(String) });
          expect(JSON.parse((await readArtifact(store, key))!.bytes.toString()).phase).toBe('apply_outcome_unknown');
          expect(reconcileRuntimeIam).toHaveBeenCalledTimes(0);
        }
        expect(execute.mock.calls.filter(([args]) => args[0] === 'apply')).toHaveLength(crash === 'before the CLI starts' ? 0 : 1);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(['corrupt file', 'incomplete manifest', 'wrong scope', 'outdated version'])(
    'rejects a saved bundle with %s before initializing tofu', async flaw => {
      const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
      const store = new InMemoryStructuralArtifactStore();
      const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
        if (args[0] === 'plan') {
          await writeFile(join(cwd, 'approved.tfplan'), 'binary plan');
          return events(noChanges);
        }
        return args[0] === 'show' ? showPlan() : '';
      });
      const options = {
        stateBucket: 'state', artifactStore: store, workDirectory: root, execute, accessToken: async () => 'token',
      };
      try {
        const { planRef } = await new GcpOpenTofuStructuralAdapter(options).planEnvironment(environment, resources);
        const prefix = structuralPlanKey(environment, planRef);
        const path = prefix + (flaw === 'corrupt file' ? '/approved.tfplan' : '/manifest.json');
        const object = (await readArtifact(store, path))!;
        if (flaw === 'corrupt file') {
          await store.put(path, Buffer.from('changed'), object.generation);
        } else {
          const manifest = JSON.parse(object.bytes.toString());
          if (flaw === 'incomplete manifest') delete manifest.files['approved.tfplan'];
          if (flaw === 'wrong scope') manifest.scope.projectId = 'different-project';
          if (flaw === 'outdated version') manifest.planVersion = 3;
          await store.put(path, artifactJson(manifest), object.generation);
        }
        execute.mockClear();
        await expect(new GcpOpenTofuStructuralAdapter(options).applyEnvironment(environment, planRef))
          .rejects.toThrow(/integrity|incomplete|unavailable for this change|outdated database metadata format/);
        await expect(new GcpOpenTofuStructuralAdapter(options).verifyPlanBundle(environment, planRef))
          .rejects.toThrow(/integrity|incomplete|unavailable for this change|outdated database metadata format/);
        expect(execute).not.toHaveBeenCalled();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('withholds the plan reference when the manifest upload fails after the bundle is written', async () => {
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
    const writes: string[] = [];
    const store = new InMemoryStructuralArtifactStore((operation, key) => {
      if (operation !== 'put') return undefined;
      writes.push(key);
      return key.endsWith('/manifest.json') ? new Error('manifest unavailable') : undefined;
    });
    const adapter = new GcpOpenTofuStructuralAdapter({
      stateBucket: 'state', artifactStore: store, workDirectory: root, accessToken: async () => 'token',
      execute: async (args, { cwd }) => {
        if (args[0] === 'show') return showPlan();
        if (args[0] === 'plan') {
          await writeFile(join(cwd, 'approved.tfplan'), 'binary plan');
          return events(noChanges);
        }
        return '';
      },
    });
    try {
      await expect(adapter.planEnvironment(environment, resources)).rejects.toThrow('manifest unavailable');
      expect(writes.at(-1)).toMatch(/\/manifest\.json$/);
      expect(writes.slice(0, -1)).toEqual(expect.arrayContaining([
        expect.stringMatching(/\/approved\.tfplan$/), expect.stringMatching(/\/approved\.tfvars\.json$/),
        expect.stringMatching(/\/main\.tf$/), expect.stringMatching(/\/plan\.json$/),
      ]));
      expect(await store.exists(writes.at(-1)!)).toEqual({ kind: 'ok', value: false });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('surfaces CLI stderr with ANSI codes and access tokens removed', async () => {
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
    try {
      execFile.mockImplementation((_file, args, _options, callback) => {
        if (args[0] === 'init') return callback(null, '', '');
        if (args[0] === 'show') return callback(null, '{}', '');
        callback(Object.assign(new Error('CLI failed'), { code: 1 }), 'Unrelated stdout',
          '\u001b[31mError: Provider rejected the input\u001b[0m\n' +
            'ya29.test-token Bearer other-token GOOGLE_OAUTH_ACCESS_TOKEN="debug-token" supplied-token');
      });
      const adapter = new GcpOpenTofuStructuralAdapter({
        stateBucket: 'soldeck-state', artifactStore: new InMemoryStructuralArtifactStore(), workDirectory: root,
        accessToken: async () => 'supplied-token',
        describeCredentials: async () => ({ path: '/example/adc.json' }),
        checkApis: async () => {},
        readDatabaseDiskSize: async () => null,
        readServiceEnv: async () => null,
      });
      await expect(adapter.planEnvironment(environment, resources)).rejects.toThrow(
        'OpenTofu plan failed: Error: Provider rejected the input ' +
        '[redacted] Bearer [redacted] GOOGLE_OAUTH_ACCESS_TOKEN=[redacted] [redacted]',
      );
    } finally {
      execFile.mockReset();
      await rm(root, { recursive: true, force: true });
    }
  });

  const privateServicesError = 'Error: Failed to delete connection; Producer services (e.g. CloudSQL, Cloud Memstore, etc.) are still using this connection.';
  const subnetError = "Error: The subnetwork resource 'projects/example/regions/us-central1/subnetworks/soldeck' " +
    "is already being used by 'projects/example/regions/us-central1/addresses/serverless-ipv4-cloudrun-example'.";

  it.each([
    ['private services access', privateServicesError, ['four days']],
    ['Cloud Run subnet', subnetError, ['one to two hours']],
    ['both network blockers', `${privateServicesError}\n${'x'.repeat(700)}\n${subnetError}`, ['four days', 'one to two hours']],
    ['unrelated subnet error', subnetError.replace('serverless-ipv4-cloudrun-example', 'static-ip'), []],
    ['permission error', 'Error: Permission denied while deleting the private service connection.', []],
  ] as const)('handles a failed destroy with %s', async (_scenario, stderr, waitingPeriods) => {
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
    try {
      execFile.mockImplementation((_file, args, _options, callback) => {
        if (args[0] === 'init') return callback(null, '', '');
        if (args[0] === 'show') return callback(null, '{}', '');
        callback(Object.assign(new Error('CLI failed'), { code: 1 }), '', `\u001b[31m${stderr}\u001b[0m\nBearer leaked-token supplied-token`);
      });
      const adapter = new GcpOpenTofuStructuralAdapter({
        stateBucket: 'soldeck-state', artifactStore: new InMemoryStructuralArtifactStore(), workDirectory: root,
        accessToken: async () => 'supplied-token',
        describeCredentials: async () => ({ path: '/example/adc.json' }),
        reconcileIamUser: async () => {},
      });
      const operation = adapter.destroyEnvironment({
        ...environment, teardownId: 'teardown-1', environmentName: 'staging', cloudTargetId: 'target-1',
        managedResources: [{ id: 'api', name: 'public-api', resourceType: 'service', spec: {} }],
      });
      if (waitingPeriods.length) {
        await expect(operation).rejects.toMatchObject({
          message: expect.stringContaining('Retry teardown'),
          cause: { message: expect.stringContaining('OpenTofu destroy failed: Error:') },
        });
        await expect(operation).rejects.toThrow('Billable workloads may already have been deleted');
        for (const waitingPeriod of waitingPeriods) await expect(operation).rejects.toThrow(waitingPeriod);
        await expect(operation).rejects.toSatisfy((error: Error) =>
          !/leaked-token|supplied-token/.test(`${error.message} ${String(error.cause)}`));
      } else {
        await expect(operation).rejects.toThrow(`OpenTofu destroy failed: ${stderr} Bearer [redacted] [redacted]`);
      }
      expect(execFile.mock.calls.map(([, args]) => args)).toEqual([
        ['init', '-input=false', '-no-color', '-backend-config=bucket=soldeck-state',
          '-backend-config=prefix=soldeck/org-1/env-1', '-backend-config=access_token=', '-lockfile=readonly'],
        ['show', '-json'],
        // No records object (the stand-in init wrote none): OpenTofu keeps its own lock then.
        ['destroy', '-auto-approve', '-input=false', '-lock-timeout=60s'],
      ]);
    } finally {
      execFile.mockReset();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('auto-enables missing GCP APIs before running OpenTofu plan and fails fast when denied', async () => {
    expect(requiredApisForResources(resources)).toEqual([
      'cloudscheduler.googleapis.com',
      'compute.googleapis.com',
      'iam.googleapis.com',
      'run.googleapis.com',
      'secretmanager.googleapis.com',
      'servicenetworking.googleapis.com',
      'sqladmin.googleapis.com',
      'storage.googleapis.com',
    ]);

    // 1. Happy path: missing APIs are turned on as the signed-in account (its one token), then the operation is polled.
    const seenCalls: Array<{ url: string; auth: string | null; body?: string }> = [];
    let pollCount = 0;
    const autoEnableFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
      seenCalls.push({ url, auth, body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.includes(':batchGet')) {
        return new Response(JSON.stringify({
          services: [
            { config: { name: 'sqladmin.googleapis.com' }, state: 'ENABLED' },
            { config: { name: 'compute.googleapis.com' }, state: 'DISABLED' },
            { config: { name: 'servicenetworking.googleapis.com' }, state: 'DISABLED' },
          ],
        }), { status: 200 });
      }
      if (url.includes(':batchEnable')) {
        return new Response(JSON.stringify({ name: 'operations/enable-123', done: false }), { status: 200 });
      }
      if (url.endsWith('/operations/enable-123')) {
        pollCount += 1;
        return new Response(JSON.stringify({ name: 'operations/enable-123', done: pollCount >= 2 }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const turnedOn = await checkRequiredGcpApis(
      'other-project-123456',
      ['compute.googleapis.com', 'servicenetworking.googleapis.com', 'sqladmin.googleapis.com'],
      'user-token',
      { fetchImpl: autoEnableFetch, pollIntervalMs: 0 },
    );
    expect(turnedOn).toEqual(['compute.googleapis.com', 'servicenetworking.googleapis.com']);
    expect(apisTurnedOnNote('other-project-123456', turnedOn)).toEqual([
      'Soldeck turned on compute.googleapis.com in other-project-123456 for this change.',
      'Soldeck turned on servicenetworking.googleapis.com in other-project-123456 for this change.',
    ]);
    expect(pollCount).toBe(2);
    expect(seenCalls.every(c => c.auth === 'Bearer user-token')).toBe(true);
    expect(seenCalls.some(c =>
      c.url.includes(':batchEnable') &&
      c.body === JSON.stringify({ serviceIds: ['compute.googleapis.com', 'servicenetworking.googleapis.com'] }),
    )).toBe(true);

    // 2. Denied: Google's reason reaches the user and OpenTofu never runs. There is no second identity to try.
    const deniedFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(':batchGet')) {
        return new Response(JSON.stringify({
          services: [
            { config: { name: 'sqladmin.googleapis.com' }, state: 'ENABLED' },
            { config: { name: 'compute.googleapis.com' }, state: 'DISABLED' },
            { config: { name: 'servicenetworking.googleapis.com' }, state: 'DISABLED' },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Permission denied to enable service',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'IAM_PERMISSION_DENIED',
          metadata: { permission: 'serviceusage.services.enable' } }] } }), { status: 403 });
    }) as unknown as typeof fetch;

    const execute = vi.fn();
    const adapter = new GcpOpenTofuStructuralAdapter({
      stateBucket: 'soldeck-state', artifactStore: new InMemoryStructuralArtifactStore(),
      workDirectory: 'unused',
      accessToken: async () => 'user-token',
      execute,
      checkApis: async (projectId, apis, token) => checkRequiredGcpApis(projectId, apis, token, { fetchImpl: deniedFetch, pollIntervalMs: 0 }),
    });
    const dbOnly = resources.filter(r => r.resourceType === 'database');
    const denied = await adapter.planEnvironment({ ...environment, resourceId: 'db' }, dbOnly).catch(error => error);
    expect(denied.message).toContain('Google Cloud did not let your Google account turn them on');
    expect(denied.message).toContain("Your Google account doesn't have serviceusage.services.enable");
    expect(denied.message).not.toMatch(/operator|gcloud auth|impersonat/i);
    expect(execute).not.toHaveBeenCalled();
  });

  it('turning on APIs before a change: Google\'s terms refusal reads in plain words with its page, refused at once or in the operation', async () => {
    const real = (await import('./fixtures/google-terms-not-accepted.json')).default;
    const sentence = "Google Cloud needs you to accept its terms once before APIs can be turned on. Open Google's terms page (https://console.developers.google.com/terms/cloud), accept them, then try again.";
    const fetchWith = (enable: () => Response, poll?: () => Response) => vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(':batchGet')) return Response.json({ services: [{ config: { name: 'run.googleapis.com' }, state: 'DISABLED' }] });
      if (url.includes(':batchEnable')) return enable();
      return poll?.() ?? Response.json({ done: false });
    }) as unknown as typeof fetch;
    const atOnce = await checkRequiredGcpApis('p-1', ['run.googleapis.com'], 'token', {
      fetchImpl: fetchWith(() => Response.json(real, { status: 400 })), pollIntervalMs: 0,
    }).catch((error: Error) => error);
    expect((atOnce as Error).message).toContain(sentence);
    const inOperation = await checkRequiredGcpApis('p-1', ['run.googleapis.com'], 'token', {
      fetchImpl: fetchWith(() => Response.json({ name: 'operations/op-1', done: false }), () => Response.json({ done: true, error: { ...real.error, code: 9 } })),
      pollIntervalMs: 0,
    }).catch((error: Error) => error);
    expect((inOperation as Error).message).toContain(sentence);
  });

  it('keeps ownership labels and day-2 resource boundaries in the HCL contract', async () => {
    const module = new URL('../infra/opentofu/serverless-core/', import.meta.url);
    const files = await Promise.all(['versions.tf', 'variables.tf', 'main.tf', 'outputs.tf']
      .map(file => readFile(new URL(file, module), 'utf8')));
    expect(files.join('\n')).not.toContain('google_secret_manager_secret_version');
    expect(files[0]).toMatch(/backend\s+"gcs"\s*\{\s*\}/);
    expect(files[2]).toMatch(/ignore_changes\s*=\s*\[template\[0\]\.containers\[0\]\.image,\s*traffic,\s*client,\s*client_version\]/);
    expect(files[2]).toMatch(/managed-by\s*=\s*"soldeck"/);
    expect(files[2]).toMatch(/soldeck-org\s*=\s*var\.organization_id/);
    expect(files[2]).toMatch(/soldeck-env\s*=\s*var\.environment_id/);
    // Services bill per request: CPU is throttled outside requests, unless a service asks for CPU
    // between requests too (cpu_always_allocated, off by default). Jobs have no such setting.
    const service = files[2].slice(files[2].indexOf('resource "google_cloud_run_v2_service" "services"'),
      files[2].indexOf('resource "google_cloud_run_v2_job" "jobs"'));
    expect(service.replace(/#.*$/gm, '')).toMatch(/resources\s*\{\s*limits\s*=\s*\{[^}]*\}\s*cpu_idle\s*=\s*!each\.value\.cpu_always_allocated\s*\}/);
    expect(files[1]).toMatch(/cpu_always_allocated\s*=\s*optional\(bool,\s*false\)/);
    expect(files[2].slice(files[2].indexOf('resource "google_cloud_run_v2_job" "jobs"'))).not.toContain('cpu_idle');
  });

  it('derives collision-free secret env var names and least-privilege IAM SQL GRANTs', async () => {
    expect(secretEnvVarName('db-password')).toBe('DB_PASSWORD');
    expect(secretEnvVarName('port')).toBe('SOLDECK_SECRET_PORT');
    expect(secretEnvVarName('soldeck-secret-port')).toBe('SOLDECK_SECRET_SOLDECK_SECRET_PORT');
    expect(secretEnvVarName('k-service')).toBe('SOLDECK_SECRET_K_SERVICE');
    expect(secretEnvVarName('cloud-run-task-index')).toBe('SOLDECK_SECRET_CLOUD_RUN_TASK_INDEX');
    expect(secretEnvVarName('cloud-run-job')).toBe('SOLDECK_SECRET_CLOUD_RUN_JOB');

    // Default runtime SQL grants USAGE (not CREATE) + sequences + explicit FOR ROLE default privileges.
    const appSql = iamUserGrantSql('soldeck-sa@my-proj.iam');
    expect(appSql).toContain('GRANT USAGE ON SCHEMA public TO "soldeck-sa@my-proj.iam";');
    expect(appSql).not.toContain('CREATE ON SCHEMA public');
    expect(appSql).toContain('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "soldeck-sa@my-proj.iam";');
    expect(appSql).toContain('ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES');

    const migrationSql = iamUserGrantSql('soldeck-sa@my-proj.iam', 'migrations', 'migrator');
    expect(migrationSql).toContain('GRANT USAGE, CREATE ON SCHEMA public TO "soldeck-sa@my-proj.iam";');
    expect(migrationSql).toContain('ALTER DEFAULT PRIVILEGES FOR ROLE "migrator" IN SCHEMA public');
  });

  it('pins fetchGoogleApi headers to Authorization (and optional Content-Type) with no quota-project header', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      const url = String(input);
      if (url.includes(':batchGet')) {
        return new Response(JSON.stringify({ services: [{ config: { name: 'run.googleapis.com' }, state: 'DISABLED' }] }), { status: 200 });
      }
      if (url.includes(':batchEnable')) {
        return new Response(JSON.stringify({ name: 'operations/op-1', done: false }), { status: 200 });
      }
      if (url.endsWith('/operations/op-1')) {
        return new Response(JSON.stringify({ name: 'operations/op-1', done: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ settings: { dataDiskSizeGb: '20' } }), { status: 200 });
    }) as unknown as typeof fetch;

    await fetchGoogleApi('https://sqladmin.googleapis.com/v1/projects/example-project/instances/db', 'tok-get', {
      timeoutMs: 15_000,
      fetchImpl: mockFetch,
    });
    await fetchGoogleApi('https://serviceusage.googleapis.com/v1/projects/example-project/services:batchEnable', 'tok-post', {
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ serviceIds: ['run.googleapis.com'] }),
      timeoutMs: 15_000,
      fetchImpl: mockFetch,
    });

    expect(calls[0].init).toMatchObject({
      headers: { Authorization: 'Bearer tok-get' },
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
    expect(Object.keys(calls[0].init?.headers as Record<string, string>)).toEqual(['Authorization']);

    expect(calls[1].init).toMatchObject({
      method: 'POST',
      headers: { Authorization: 'Bearer tok-post', 'Content-Type': 'application/json' },
      body: JSON.stringify({ serviceIds: ['run.googleapis.com'] }),
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
    expect(Object.keys(calls[1].init?.headers as Record<string, string>).sort()).toEqual(['Authorization', 'Content-Type']);

    // Verify checkRequiredGcpApis (batchGet, batchEnable, poll), readDatabaseDiskSize, and
    // inspectExternalDatabase all send Authorization with redirect: 'error' and no x-goog-user-project.
    calls.length = 0;
    await checkRequiredGcpApis('example-project', ['run.googleapis.com'], 'tok-apis', {
      fetchImpl: mockFetch,
      pollIntervalMs: 0,
    });
    vi.stubGlobal('fetch', mockFetch);
    try {
      await readDatabaseDiskSize('example-project', 'db', 'tok-disk');
      await inspectExternalDatabase(
        { id: 'ext-db-1', projectId: 'example-project', region: 'us-central1', instanceName: 'db' },
        'tok-inspect',
      );
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls).toHaveLength(5);
    for (const call of calls) {
      const headerNames = Object.keys((call.init?.headers as Record<string, string>) ?? {}).map(k => k.toLowerCase());
      expect(headerNames).toContain('authorization');
      expect(headerNames).not.toContain('x-goog-user-project');
      expect(call.init?.redirect).toBe('error');
    }
  });
});
