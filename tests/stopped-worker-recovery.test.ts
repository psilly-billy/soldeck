/**
 * A worker stopped hard in the middle of a change (a crash, a power cut, Task Manager): the lock it
 * held on the records, and the change it left waiting for a decision.
 *
 * - The lock of a stopped worker of this install on this computer is removed by Soldeck itself, by
 *   its generation, once this computer proves nothing of that command still runs, from its record of
 *   the lock (packages/gcp/src/tofu-lock-holder.ts): the operating system's count of starts says
 *   the computer started again since (never the clock), or neither the worker nor the OpenTofu process
 *   it started runs any more. Every other lock stays.
 * - Any lock the user confirms in the app is released by its lock ID only (`releaseStateLockByHand`).
 * - "Check again and continue" plans afresh against Google Cloud when the executor provably runs no
 *   OpenTofu any more: it finishes the change, or ends it saying what is left.
 *
 * The OpenTofu answers are modelled on OpenTofu 1.13.9 with provider 7.21.0 (`tofu show -json` of a
 * saved plan: `resource_changes` with `change.actions`; `tofu show -json` of the records: `values`).
 */
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenTofuEnvironment, PlannedResource, StructuralRecoveryCommand } from '../packages/core/src/managed-resources';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { initTofuSession } from '../apps/worker/src/tofu-command';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import { artifactDigest, artifactJson, readArtifact, structuralPlanKey } from '../packages/gcp/src/structural-artifact-store';
import { assertBackendUnlocked, readBackendStateVersion } from '../packages/gcp/src/structural-apply-recovery';
import { assertSavedPlanStateCurrent } from '../packages/gcp/src/structural-plan-bundle';
import { noteLockHolder, readLockHolder, type LockHolderRecord } from '../packages/gcp/src/tofu-lock-holder';
import {
  acquireStateLock, forgetUnreleasedStateLocks, provablyAbandoned, releaseStateLockByHand, StateLockReleaseError,
  type ThisComputer,
} from '../packages/gcp/src/tofu-state-lock';

/** Makes this computer's record of a lock fail to be written (after its first write) or removed, for one test. */
const recordFaults = vi.hoisted(() => ({ failAfterNoted: false, failRemove: false }));
vi.mock('../packages/gcp/src/tofu-lock-holder', async original => {
  const real = await original<typeof import('../packages/gcp/src/tofu-lock-holder')>();
  return {
    ...real,
    noteLockHolder: (...args: Parameters<typeof real.noteLockHolder>) =>
      recordFaults.failAfterNoted && args[0].stage !== 'noted' ? false : real.noteLockHolder(...args),
    removeLockHolder: (...args: Parameters<typeof real.removeLockHolder>) => recordFaults.failRemove ? false : real.removeLockHolder(...args),
  };
});

const INSTALL = '6f1c2b8e-4d3a-4c55-9a1e-0b7d2c3e4f50';
const OTHER_INSTALL = '0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d';
const PREFIX = 'soldeck/org-1/env-1';
const KEY = `${PREFIX}/default.tflock`;
const RECORDS = `${PREFIX}/default.tfstate`;

let holderDirectory = '';
/** Process numbers of programs that have ended (started here and waited for): nothing runs under them. */
let gone: number[] = [];

beforeAll(async () => {
  holderDirectory = await mkdtemp(join(tmpdir(), 'soldeck-holder-test-'));
  gone = [0, 1].map(() => spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid);
});
afterAll(async () => {
  await rm(holderDirectory, { recursive: true, force: true });
});
beforeEach(async () => {
  // Every in-memory store numbers its objects from 1: no record of an earlier test may match.
  await rm(holderDirectory, { recursive: true, force: true });
  await mkdir(holderDirectory, { recursive: true });
});
afterEach(() => {
  recordFaults.failAfterNoted = false;
  recordFaults.failRemove = false;
  forgetUnreleasedStateLocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** A lock exactly as `acquireStateLock` writes it, for a worker with process number `pid`. */
function soldeckLock({ pid = gone[0]!, install = INSTALL as string | null, host = hostname(), created = new Date().toISOString() } = {}) {
  return Buffer.from(JSON.stringify({
    ID: 'c8b0f1a2-3d4e-4f50-8a6b-7c8d9e0f1a2b', Operation: 'OperationTypeApply',
    Info: `Soldeck (worker ${pid}${install ? `, install ${install}` : ''}): OpenTofu apply`,
    Who: `soldeck@${host}`, Version: 'soldeck', Created: created, Path: `gs://example-records/${KEY}`,
  }));
}

/** An OpenTofu lock as OpenTofu 1.13.9 writes it (measured): of OpenTofu run by hand on this computer. */
const tofuLock = () => Buffer.from(JSON.stringify({
  ID: 'fa37e07a-6787-a846-bb45-ee31d6dd075b', Operation: 'OperationTypeApply', Info: '', Who: `someone@${hostname()}`,
  Version: '1.13.9', Created: new Date().toISOString(), Path: `gs://example-records/${KEY}`,
}));

/** This start of the computer, as the records of these tests name it (`currentBootId` in real use). */
const BOOT = 'boot-now';
const computer = (overrides: Partial<ThisComputer> = {}): Partial<ThisComputer> => ({
  holderDirectory, bootId: BOOT, platform: process.platform, ...overrides,
});

async function lockedStore(bytes: Buffer) {
  const store = new InMemoryStructuralArtifactStore();
  await store.put(RECORDS, Buffer.from('{}'), '0');
  const put = await store.put(KEY, bytes, '0');
  if (put.kind !== 'ok') throw new Error('lock not written');
  return { store, generation: put.value };
}

function note(generation: string, record: Partial<LockHolderRecord> = {}) {
  noteLockHolder({ key: KEY, generation, workerPid: gone[0]!, stage: 'running', tofuPids: [gone[1]!], bootId: BOOT,
    platform: process.platform, ...record }, holderDirectory);
}

describe('the lock of a stopped worker', () => {
  it('is removed by its generation when neither the worker nor its OpenTofu runs any more', async () => {
    const { store, generation } = await lockedStore(soldeckLock());
    note(generation);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(assertBackendUnlocked(store, PREFIX, { installId: INSTALL, computer: computer() })).resolves.toBeUndefined();
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: false });
    expect(readLockHolder(KEY, generation, holderDirectory)).toBeNull();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`lock ID ${generation}`));
  });

  it('is removed too where a saved plan is checked against the records before it is applied', async () => {
    const store = new InMemoryStructuralArtifactStore();
    await store.put(RECORDS, Buffer.from(JSON.stringify({ version: 4, lineage: 'records', serial: 3, resources: [] })), '0');
    const put = await store.put(KEY, soldeckLock(), '0');
    if (put.kind !== 'ok') throw new Error('lock not written');
    note(put.value);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const planned = await readBackendStateVersion(store, PREFIX);
    await expect(assertSavedPlanStateCurrent(store, PREFIX, planned, { installId: INSTALL, computer: computer() })).resolves.toEqual(planned);
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: false });
  });

  it('is removed when the operating system says the computer started again since its record was written, even mid-start of OpenTofu', async () => {
    const { store, generation } = await lockedStore(soldeckLock());
    note(generation, { bootId: 'boot-before', stage: 'starting', tofuPids: [] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await assertBackendUnlocked(store, PREFIX, { installId: INSTALL, computer: computer({ runs: () => false }) });
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: false });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('before this computer was restarted'));
  });

  it('after a restart, this worker having the old worker\'s process number does not keep the lock (it started in this start)', async () => {
    const { store, generation } = await lockedStore(soldeckLock({ pid: process.pid }));
    note(generation, { bootId: 'boot-before', workerPid: process.pid, tofuPids: [] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await assertBackendUnlocked(store, PREFIX, { installId: INSTALL, computer: computer({ runs: pid => pid === process.pid }) });
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: false });
  });

  it('a lock that looks hours older than this start of the computer by the clock still stays while its worker runs (a clock set after the lock)', async () => {
    // The clock was two hours behind when the lock was taken, then synchronised: by the clock the lock predates the start.
    const { store, generation } = await lockedStore(soldeckLock({ created: new Date(Date.now() - 4 * 3_600_000).toISOString() }));
    note(generation);
    expect(provablyAbandoned(KEY, { generation, bytes: soldeckLock() }, INSTALL, computer({ runs: pid => pid === gone[0] }))).toBeNull();
    await expect(assertBackendUnlocked(store, PREFIX, { installId: INSTALL, computer: computer({ runs: pid => pid === gone[0] }) }))
      .rejects.toThrow(/lock is held/);
  });

  it('after a restart, a running process with a number the record names still keeps it', async () => {
    const { store, generation } = await lockedStore(soldeckLock());
    note(generation, { bootId: 'boot-before' });
    expect(provablyAbandoned(KEY, { generation, bytes: soldeckLock() }, INSTALL, computer({ runs: pid => pid === gone[1] }))).toBeNull();
    await expect(assertBackendUnlocked(store, PREFIX, { installId: INSTALL, computer: computer({ runs: pid => pid === gone[0] }) }))
      .rejects.toThrow(/lock is held/);
  });

  it('a restart is never proven when the system does not say which start of the computer this is', async () => {
    const { store, generation } = await lockedStore(soldeckLock());
    note(generation, { bootId: null, stage: 'starting', tofuPids: [] });
    expect(provablyAbandoned(KEY, { generation, bytes: soldeckLock() }, INSTALL, computer({ bootId: 'boot-now', runs: () => false }))).toBeNull();
    note(generation, { bootId: 'boot-before', stage: 'starting', tofuPids: [] });
    expect(provablyAbandoned(KEY, { generation, bytes: soldeckLock() }, INSTALL, computer({ bootId: null, runs: () => false }))).toBeNull();
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: true });
  });

  const kept: { label: string; bytes: () => Buffer; record?: Partial<LockHolderRecord> | null; overrides?: Partial<ThisComputer>; installId?: string }[] = [
    { label: 'another install took it', bytes: () => soldeckLock({ install: OTHER_INSTALL }) },
    { label: 'an older Soldeck took it (no install named)', bytes: () => soldeckLock({ install: null }) },
    { label: 'OpenTofu run by hand took it', bytes: tofuLock },
    { label: 'a worker on another computer took it', bytes: () => soldeckLock({ host: 'another-computer' }) },
    { label: 'its worker still runs', bytes: () => soldeckLock(), overrides: { runs: pid => pid === gone[0] } },
    { label: 'the OpenTofu it started still runs', bytes: () => soldeckLock(), overrides: { runs: pid => pid === gone[1] } },
    { label: 'nothing is known of its OpenTofu', bytes: () => soldeckLock(), record: null },
    { label: 'it stopped while it started OpenTofu', bytes: () => soldeckLock(), record: { stage: 'starting', tofuPids: [] } },
    { label: 'the record names another worker', bytes: () => soldeckLock(), record: { workerPid: 12 } },
    { label: 'this worker took it', bytes: () => soldeckLock({ pid: process.pid }), record: { workerPid: process.pid } },
    { label: 'the caller names no install', bytes: () => soldeckLock(), installId: '' },
    { label: 'its record was written under another operating system (a worker in WSL sharing the folder)', bytes: () => soldeckLock(),
      record: { platform: process.platform === 'win32' ? 'linux' : 'win32', bootId: 'boot-of-wsl' } },
  ];
  it.each(kept)('stays when $label', async ({ bytes, record, overrides, installId }) => {
    const { store, generation } = await lockedStore(bytes());
    if (record !== null) note(generation, record);
    const error = await assertBackendUnlocked(store, PREFIX, { installId: installId ?? INSTALL, computer: computer({ runs: () => false, ...overrides }) })
      .then(() => null, failure => failure as Error);
    expect(error?.message).toMatch(/^The OpenTofu backend lock is held\./);
    expect(error?.message).toContain('"Release the lock and check again"');
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: true });
  });

  it('stays when its record names another generation of the lock', async () => {
    const { store, generation } = await lockedStore(soldeckLock());
    note(String(Number(generation) + 1));
    expect(provablyAbandoned(KEY, { generation, bytes: soldeckLock() }, INSTALL, computer({ runs: () => false }))).toBeNull();
    await expect(assertBackendUnlocked(store, PREFIX, { installId: INSTALL, computer: computer({ runs: () => false }) })).rejects.toThrow(/lock is held/);
  });

  it('a lock that replaced it between the read and the removal stays: the removal names the generation it read', async () => {
    const { store, generation } = await lockedStore(soldeckLock());
    note(generation);
    const stale = await store.get(KEY);
    // OpenTofu run by hand took a new lock right after Soldeck read the old one.
    await store.remove(KEY, generation);
    await store.put(KEY, tofuLock(), '0');
    vi.spyOn(store, 'get').mockResolvedValueOnce(stale);
    await expect(assertBackendUnlocked(store, PREFIX, { installId: INSTALL, computer: computer() })).rejects.toThrow(/lock is held/);
    const left = await store.get(KEY);
    expect(left.kind === 'ok' && JSON.parse(left.value.bytes.toString()).Version).toBe('1.13.9');
  });

  it('is taken over by the next command of this install, which then holds its own lock', async () => {
    const { store, generation } = await lockedStore(soldeckLock());
    note(generation);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const held = await acquireStateLock(store, { bucket: 'example-records', key: KEY, args: ['plan'], installId: INSTALL, computer: computer() });
    expect(held.generation).not.toBe(generation);
    const now = await store.get(KEY);
    expect(now.kind === 'ok' && JSON.parse(now.value.bytes.toString()).Info).toBe(`Soldeck (worker ${process.pid}, install ${INSTALL}): OpenTofu plan`);
  });
});

describe('what a command records about the lock it holds', () => {
  it('names the install in the lock, and the OpenTofu process on this computer while it runs; both go with the lock', async () => {
    vi.stubEnv('SOLDECK_LOCK_HOLDER_DIR', holderDirectory);
    const store = new InMemoryStructuralArtifactStore();
    await store.put(RECORDS, Buffer.from('{}'), '0');
    let during: LockHolderRecord | null = null;
    let info = '';
    const run = await initTofuSession({
      cwd: tmpdir(), bucket: 'example-records', prefix: PREFIX, stateLock: store, installId: INSTALL,
      execute: async (args, options) => {
        if (args[0] === 'init') return '';
        options.onSpawn?.(4242);
        const lock = await store.get(KEY);
        if (lock.kind === 'ok') {
          info = JSON.parse(lock.value.bytes.toString()).Info;
          during = readLockHolder(KEY, lock.value.generation, holderDirectory);
        }
        return '';
      },
      describeCredentials: async () => ({ path: null }), accessToken: async () => 'made-up-token',
    });
    await run(['apply', '-lock-timeout=60s', 'p']);
    expect(info).toBe(`Soldeck (worker ${process.pid}, install ${INSTALL}): OpenTofu apply`);
    expect(during).toMatchObject({ key: KEY, workerPid: process.pid, stage: 'running', tofuPids: [4242] });
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: false });
    expect(readLockHolder(KEY, during!.generation, holderDirectory)).toBeNull();
  });

  /** A command whose record cannot be written once the lock is taken (a file another program holds, a full disk). */
  async function withUnwritableRecord(removable: boolean) {
    vi.stubEnv('SOLDECK_LOCK_HOLDER_DIR', holderDirectory);
    const store = new InMemoryStructuralArtifactStore();
    await store.put(RECORDS, Buffer.from('{}'), '0');
    const started: { args: string; record: LockHolderRecord | null }[] = [];
    const run = await initTofuSession({
      cwd: tmpdir(), bucket: 'example-records', prefix: PREFIX, stateLock: store, installId: INSTALL,
      execute: async (args, options) => {
        if (args[0] === 'init') return '';
        const lock = await store.get(KEY);
        started.push({ args: args[0]!, record: lock.kind === 'ok' ? readLockHolder(KEY, lock.value.generation, holderDirectory) : null });
        options.onSpawn?.(4242);
        return '';
      },
      describeCredentials: async () => ({ path: null }), accessToken: async () => 'made-up-token',
    });
    // The record of the lock ("noted") is written; every write after it fails, and so does removing it when `removable` is false.
    recordFaults.failAfterNoted = true;
    recordFaults.failRemove = !removable;
    return { store, started, run };
  }

  it('starts no OpenTofu, and releases its lock, when the record cannot be written and the earlier one cannot be removed', async () => {
    const { store, started, run } = await withUnwritableRecord(false);
    await expect(run(['apply', '-lock-timeout=60s', 'p'])).rejects.toThrow(/could not write its note of OpenTofu's lock on this computer .*did not start/);
    expect(started).toEqual([]);
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: false });
  });

  it('when only the write fails, removes the earlier record before OpenTofu starts: no record may say "not started" while it runs', async () => {
    const { started, run } = await withUnwritableRecord(true);
    await run(['apply', '-lock-timeout=60s', 'p']);
    expect(started).toEqual([{ args: 'apply', record: null }]);
  });
});

describe('where the records of the locks are kept', () => {
  it('in Soldeck\'s own .local folder of this checkout, not the shared temporary folder', async () => {
    vi.stubEnv('SOLDECK_LOCK_HOLDER_DIR', '');
    const { lockHolderDirectory } = await import('../packages/gcp/src/tofu-lock-holder');
    const repository = join(dirname(fileURLToPath(import.meta.url)), '..');
    expect(lockHolderDirectory()).toBe(join(repository, '.local', 'tofu-lock-holders'));
    expect(lockHolderDirectory().startsWith(tmpdir())).toBe(false);
  });

  it('each record names the start of the computer it was written in, as the operating system names it', () => {
    noteLockHolder({ key: KEY, generation: '41', workerPid: gone[0]!, stage: 'noted', tofuPids: [] }, holderDirectory);
    const record = readLockHolder(KEY, '41', holderDirectory);
    expect(record?.platform).toBe(process.platform);
    // Linux boot_id, macOS kern.bootsessionuuid, Windows' boot counter: never empty, and never a time.
    if (record?.bootId !== null) expect(record?.bootId).toMatch(/^(windows-\d+|[0-9a-f-]{36}|[0-9A-F-]{36})$/);
  });
});

describe('the message of a lock this computer\'s record says is still in use', () => {
  it('says the OpenTofu the stopped worker started still runs, and to wait or restart the computer before releasing it', async () => {
    const { store, generation } = await lockedStore(soldeckLock());
    note(generation);
    const error = await assertBackendUnlocked(store, PREFIX, { installId: INSTALL, computer: computer({ runs: pid => pid === gone[1] }) })
      .then(() => null, failure => failure as Error);
    expect(error?.message).toContain(`Soldeck's own record on this computer says that OpenTofu (process ${gone[1]}), which that worker started, is still running`);
    expect(error?.message).toContain('Wait until it has ended (OpenTofu stops by itself within 90 minutes), or restart the computer');
    expect(error?.message).toContain('Release it only if you have ended that process yourself');
    expect(error?.message).not.toContain('no OpenTofu run by hand is working');
  });

  it('says a stopped worker was starting OpenTofu, so a process Soldeck cannot name may run', async () => {
    const { store, generation } = await lockedStore(soldeckLock());
    note(generation, { stage: 'starting', tofuPids: [] });
    await expect(assertBackendUnlocked(store, PREFIX, { installId: INSTALL, computer: computer({ runs: () => false }) }))
      .rejects.toThrow(/stopped while it was starting OpenTofu, so an OpenTofu process Soldeck cannot name may still run\. Restart the computer to be sure/);
  });

  it('a lock of OpenTofu run by hand gets the plain wording', async () => {
    const { store } = await lockedStore(tofuLock());
    await expect(assertBackendUnlocked(store, PREFIX, { installId: INSTALL, computer: computer({ runs: () => false }) }))
      .rejects.toThrow(/If none is \(no Soldeck worker and no OpenTofu run by hand is working on this Environment\): where a change or a teardown waits/);
  });
});

describe('a lock the user releases in the app', () => {
  it('is released by its lock ID only; a lock taken meanwhile stays', async () => {
    const { store, generation } = await lockedStore(tofuLock());
    await expect(releaseStateLockByHand(store, KEY, String(Number(generation) + 5))).rejects.toThrow(StateLockReleaseError);
    await expect(releaseStateLockByHand(store, KEY, String(Number(generation) + 5))).rejects.toThrow(/lock changed since you looked: its lock ID is now/);
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: true });
    await releaseStateLockByHand(store, KEY, generation);
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: false });
    // Already gone is fine.
    await expect(releaseStateLockByHand(store, KEY, generation)).resolves.toBeUndefined();
    await expect(releaseStateLockByHand(store, KEY, 'not digits')).rejects.toThrow('not a lock ID');
  });
});

// --- "Check again and continue" after a worker was stopped in the middle of an apply. ---

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-1', resourceId: 'api', installId: INSTALL,
};
const resources: PlannedResource[] = [{ id: 'api', resourceType: 'service', spec: {
  name: 'web', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3,
  ingress: 'public', computeDriver: 'cloud_run',
} }];
const serviceAddress = 'google_cloud_run_v2_service.services["api"]';
const serviceValues = { name: 'web', location: 'us-central1', project: 'example-project', id: 'projects/example-project/locations/us-central1/services/web' };
/** The approved plan: the service's maximum instances go from 5 to 3. */
const approvedView = {
  format_version: '1.2',
  planned_values: { root_module: { resources: [{ address: serviceAddress, mode: 'managed', type: 'google_cloud_run_v2_service', values: serviceValues }] } },
  resource_changes: [{ address: serviceAddress, mode: 'managed', type: 'google_cloud_run_v2_service',
    change: { actions: ['update'], before: { ...serviceValues, scaling: [{ max_instance_count: 5 }] }, after: { ...serviceValues, scaling: [{ max_instance_count: 3 }] } } }],
};
const stateView = { format_version: '1.2', values: approvedView.planned_values };
const resume: StructuralRecoveryCommand = { actor: 'someone@example.test', request: { action: 'reverify_and_resume' } };

async function stoppedApply(checkpointFields: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-stopped-test-'));
  const store = new InMemoryStructuralArtifactStore();
  await store.putImmutable(RECORDS, artifactJson({ lineage: 'original', serial: 2 }));
  /** What a fresh plan against Google Cloud still wants (Google's side of the story). */
  let left: unknown[] = [];
  const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
    if (args[0] === 'plan') {
      await writeFile(join(cwd, args.find(arg => arg.startsWith('-out='))!.slice(5)), 'binary plan');
      return JSON.stringify({ type: 'change_summary', changes: { add: 0, change: left.length, remove: 0 } });
    }
    if (args[0] === 'show') {
      if (!args[2]) return JSON.stringify(stateView);
      if (args[2] === 'verify.tfplan') return JSON.stringify({ ...approvedView, resource_changes: left, prior_state: stateView });
      return JSON.stringify(approvedView);
    }
    if (args[0] === 'apply') throw new Error('Recovery must not apply anything.');
    return '';
  });
  const adapter = new GcpOpenTofuStructuralAdapter({
    stateBucket: 'state', artifactStore: store, workDirectory: root, execute, accessToken: async () => 'token',
    reconcileRuntimeIam: async () => {},
  });
  const { planRef } = await adapter.planEnvironment(environment, resources);
  const prefix = structuralPlanKey(environment, planRef);
  const manifest = (await readArtifact(store, prefix + '/manifest.json'))!;
  const state = (await readArtifact(store, RECORDS))!;
  // The worker was stopped 3 s into OpenTofu's apply: its lease ran out, and OpenTofu never wrote the records.
  await store.putImmutable(prefix + '/apply.json', artifactJson({
    phase: 'apply_outcome_unknown', recoveryReason: 'Structural apply job terminated without a verified completion receipt.',
    changeId: environment.changeId, runId: 'executor', planDigest: artifactDigest(manifest.bytes),
    preApplyState: { lineage: 'original', serial: 2, generation: state.generation },
    executorStatus: 'running', executorLeaseExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    ...checkpointFields,
  }));
  execute.mockClear();
  return {
    adapter, store, planRef, execute, prefix,
    googleStillWants: (changes: unknown[]) => { left = changes; },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

describe('"Check again and continue" after a worker was stopped in the middle of an apply', () => {
  it('finishes the change when Google Cloud already has everything, although the records never moved on', async () => {
    const fixture = await stoppedApply();
    try {
      await expect(fixture.adapter.reconcileEnvironment(environment, fixture.planRef, resume)).resolves.toMatchObject({ outcome: 'resumed', nativeName: 'web' });
      expect(fixture.execute.mock.calls.filter(([args]) => args[0] === 'apply')).toHaveLength(0);
      expect(JSON.parse((await readArtifact(fixture.store, fixture.prefix + '/apply.json'))!.bytes.toString()).phase).toBe('complete');
    } finally {
      await fixture.cleanup();
    }
  });

  it('ends the change and says what is left when Google Cloud does not have it all', async () => {
    const fixture = await stoppedApply();
    try {
      fixture.googleStillWants(approvedView.resource_changes);
      const result = await fixture.adapter.reconcileEnvironment(environment, fixture.planRef, resume);
      expect(result).toMatchObject({ outcome: 'unfinished', state: { lineage: 'original', serial: 2 } });
      expect(result.outcome === 'unfinished' && result.message).toBe('The change is not complete in Google Cloud. Not done yet: update Service web.');
    } finally {
      await fixture.cleanup();
    }
  });

  it('still waits while the executor holds a live lease, and for an executor without a lease (an older Soldeck)', async () => {
    const live = await stoppedApply({ executorLeaseExpiresAt: new Date(Date.now() + 60_000).toISOString() });
    try {
      await expect(live.adapter.reconcileEnvironment(environment, live.planRef, resume)).rejects.toThrow('live lease');
    } finally {
      await live.cleanup();
    }
    const legacy = await stoppedApply({ executorStatus: undefined, executorLeaseExpiresAt: undefined });
    try {
      await expect(legacy.adapter.reconcileEnvironment(environment, legacy.planRef, resume)).rejects.toThrow('may still be starting');
    } finally {
      await legacy.cleanup();
    }
  });

  it('removes the lock the stopped worker left, then finishes', async () => {
    vi.stubEnv('SOLDECK_LOCK_HOLDER_DIR', holderDirectory);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fixture = await stoppedApply();
    try {
      const put = await fixture.store.put(KEY, soldeckLock(), '0');
      if (put.kind !== 'ok') throw new Error('lock not written');
      note(put.value);
      await expect(fixture.adapter.reconcileEnvironment(environment, fixture.planRef, resume)).resolves.toMatchObject({ outcome: 'resumed' });
      expect(await fixture.store.exists(KEY)).toEqual({ kind: 'ok', value: false });
    } finally {
      await fixture.cleanup();
    }
  });

  it('releases a lock it cannot prove free only when asked, by the lock ID shown, then checks again', async () => {
    const fixture = await stoppedApply();
    try {
      const put = await fixture.store.put(KEY, tofuLock(), '0');
      if (put.kind !== 'ok') throw new Error('lock not written');
      await expect(fixture.adapter.reconcileEnvironment(environment, fixture.planRef, resume)).rejects.toThrow(/lock is held.*its lock ID is \d+/s);
      const wrong = { ...resume, request: { action: 'reverify_and_resume' as const, releaseLockId: String(Number(put.value) + 1) } };
      await expect(fixture.adapter.reconcileEnvironment(environment, fixture.planRef, wrong)).rejects.toThrow('lock changed since you looked');
      expect(await fixture.store.exists(KEY)).toEqual({ kind: 'ok', value: true });
      const release = { ...resume, request: { action: 'reverify_and_resume' as const, releaseLockId: put.value } };
      await expect(fixture.adapter.reconcileEnvironment(environment, fixture.planRef, release)).resolves.toMatchObject({ outcome: 'resumed' });
      expect(await fixture.store.exists(KEY)).toEqual({ kind: 'ok', value: false });
    } finally {
      await fixture.cleanup();
    }
  });
});
