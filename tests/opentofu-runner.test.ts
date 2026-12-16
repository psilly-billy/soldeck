import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { EnvironmentDestroyContext } from '../packages/core/src/audit-teardown';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { artifactJson, readArtifact, structuralPlanKey } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import { IamPolicyBusyError } from '../packages/gcp/src/runtime-iam-reconciler';
import { TEARDOWN_GOOGLE_BUSY_RETRIES, TEARDOWN_GOOGLE_BUSY_WAIT_MS } from '../packages/core/src/audit-teardown';

const context: EnvironmentDestroyContext = {
  teardownId: 'teardown-1', organizationId: 'org-1', environmentId: 'env-1', environmentName: 'production',
  cloudTargetId: 'target-1', projectId: 'project-1', region: 'us-central1', managedResources: [],
};
const backendState = 'soldeck/org-1/env-1/default.tfstate';
// As `tofu show -json` lists them: a bucket is keyed by its Managed Resource id, its own name is in `before`.
const bucketId = 'd122e729-51a8-44ed-ab93-725928694114';
const bucket = { address: `google_storage_bucket.buckets["${bucketId}"]`, type: 'google_storage_bucket', mode: 'managed', name: 'buckets', index: bucketId };
const subnet = { address: 'google_compute_subnetwork.private', type: 'google_compute_subnetwork', mode: 'managed', name: 'private' };

async function withDestroyPlan(
  run: (fixture: Awaited<ReturnType<typeof fixtureFor>>) => Promise<void>,
  hasInitialState = true,
  sleep?: (ms: number) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), 'soldeck-destroy-plan-'));
  try {
    await run(await fixtureFor(directory, hasInitialState, sleep));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function fixtureFor(workDirectory: string, hasInitialState: boolean, sleep?: (ms: number) => Promise<void>) {
  const store = new InMemoryStructuralArtifactStore();
  const setState = async (serial: number) => {
    const current = await readArtifact(store, backendState);
    await store.put(backendState, artifactJson({ lineage: 'environment-lineage', serial }), current?.generation ?? '0');
  };
  if (hasInitialState) await setState(1);
  let remaining = hasInitialState ? [bucket, subnet] : [];
  let outcome: 'success' | 'partial' | 'ambiguous' = 'success';
  let journalKey: string;
  const stateView = () => ({ format_version: '1.2', values: { root_module: { resources: remaining } } });
  const planView = () => JSON.stringify({
    format_version: '1.2', planned_values: {}, prior_state: stateView(),
    resource_changes: remaining.map(resource => ({
      ...resource, change: { actions: ['delete'], before: resource === bucket ? { name: 'assets', force_destroy: true } : { name: 'soldeck-private' } },
    })),
  });
  const execute = vi.fn(async (args: readonly string[], { cwd, signal }: { cwd: string; signal?: AbortSignal }) => {
    switch (args[0]) {
      case 'init':
        if (!args.includes('-lockfile=readonly')) await writeFile(join(cwd, '.terraform.lock.hcl'), 'providers');
        return '';
      case 'plan':
        expect(args).toContain('-destroy');
        if (args.includes('-out=approved.tfplan')) await writeFile(join(cwd, 'approved.tfplan'), 'original binary plan');
        // As real OpenTofu: with -detailed-exitcode a plan that still has changes exits with 2, which the executor reports as a failed command.
        if (args.includes('-detailed-exitcode') && remaining.length) throw new Error('OpenTofu plan failed (exit status 2).');
        return '';
      case 'show':
        return args[2] ? planView() : JSON.stringify(stateView());
      case 'apply':
        expect(signal?.aborted).toBe(false);
        expect(args.at(-1)).toBe('approved.tfplan');
        expect(await readFile(join(cwd, 'approved.tfplan'), 'utf8')).toBe('original binary plan');
        expect(JSON.parse((await readArtifact(store, journalKey))!.bytes.toString())).toMatchObject({ phase: 'apply_started' });
        remaining = outcome === 'partial' ? [subnet] : [];
        if (hasInitialState) await setState(2);
        if (outcome !== 'success') throw new Error('Apply lost its connection.');
        return '';
      default:
        throw new Error(`Unexpected OpenTofu command ${args[0]}`);
    }
  });
  const reconcileRuntimeIam = vi.fn(async () => {
    expect(JSON.parse((await readArtifact(store, journalKey))!.bytes.toString()).phase).toMatch(/apply_started|applied|apply_outcome_unknown/);
  });
  const runner = new GcpOpenTofuStructuralAdapter({
    artifactStore: store, stateBucket: 'soldeck-state', workDirectory, execute,
    accessToken: async () => 'test-token', reconcileRuntimeIam, ...(sleep ? { sleep } : {}),
  });
  const plan = await runner.planEnvironmentDestroy(context);
  const prefix = structuralPlanKey(context, plan.planRef);
  journalKey = prefix + '/apply.json';
  return { runner, plan, prefix, store, setState, execute, reconcileRuntimeIam, setOutcome: (value: typeof outcome) => { outcome = value; } };
}

test('teardown applies the saved binary plan after durable journaling and previews supporting infrastructure and bucket deletions', async () => {
  await withDestroyPlan(async ({ runner, plan, prefix, store, execute, reconcileRuntimeIam }) => {
    // Names the user knows and plain words: no OpenTofu address, internal id or engine setting.
    expect(plan.preview).toContain('- Delete Bucket assets and every file in it, older versions included');
    expect(plan.preview).toContain('- And 1 supporting piece Soldeck made for them: 1 private subnet');
    expect(plan.preview).not.toMatch(/google_|force_destroy|d122e729/);
    expect(await readArtifact(store, prefix + '/.terraform.lock.hcl')).toBeTruthy();
    await runner.verifyEnvironmentDestroyPlan(context, plan);
    await runner.destroyEnvironment(context, plan);
    expect(execute.mock.calls.filter(([args]) => args[0] === 'apply')).toHaveLength(1);
    expect(execute.mock.calls.some(([args]) => args[0] === 'destroy')).toBe(false);
    expect(reconcileRuntimeIam).toHaveBeenCalledTimes(2);
    expect(await runner.reconcileEnvironmentDestroy(context, plan)).toEqual({ outcome: 'applied' });
  });
});

test('rejects both a mismatched digest and a tampered binary plan before IAM cleanup', async () => {
  await withDestroyPlan(async ({ runner, plan, prefix, store, execute, reconcileRuntimeIam }) => {
    await expect(runner.destroyEnvironment(context, { ...plan, planDigest: 'stale' })).rejects.toThrow(/integrity/);
    const key = prefix + '/approved.tfplan';
    await store.put(key, Buffer.from('modified binary plan'), (await readArtifact(store, key))!.generation);
    await expect(runner.verifyEnvironmentDestroyPlan(context, plan)).rejects.toThrow(/integrity/);
    await expect(runner.destroyEnvironment(context, plan)).rejects.toThrow(/integrity/);
    expect(reconcileRuntimeIam).not.toHaveBeenCalled();
    expect(execute.mock.calls.some(([args]) => args[0] === 'apply')).toBe(false);
  });
});

test('rejects backend drift before IAM cleanup even when destroy is called without a separate verification step', async () => {
  await withDestroyPlan(async ({ runner, plan, setState, reconcileRuntimeIam, execute }) => {
    await setState(2);
    await expect(runner.verifyEnvironmentDestroyPlan(context, plan)).rejects.toThrow(/state changed/);
    await expect(runner.destroyEnvironment(context, plan)).rejects.toThrow(/state changed/);
    expect(reconcileRuntimeIam).not.toHaveBeenCalled();
    expect(execute.mock.calls.some(([args]) => args[0] === 'apply')).toBe(false);
  });
});

test.each([
  ['partial', 'recovery_required'],
  ['ambiguous', 'applied'],
] as const)('reconciles an interrupted %s apply without replaying it', async (failure, outcome) => {
  await withDestroyPlan(async ({ runner, plan, execute, setOutcome }) => {
    setOutcome(failure);
    await expect(runner.destroyEnvironment(context, plan)).rejects.toThrow(/lost its connection/);
    await expect(runner.destroyEnvironment(context, plan)).rejects.toThrow(/already started/);
    await expect(runner.reconcileEnvironmentDestroy(context, plan)).resolves.toMatchObject({ outcome });
    expect(execute.mock.calls.filter(([args]) => args[0] === 'apply')).toHaveLength(1);
    if (failure === 'partial') {
      // What is left is read from the saved check plan, so the user is told what it found.
      await expect(runner.reconcileEnvironmentDestroy(context, plan)).resolves.toEqual({ outcome: 'recovery_required',
        reason: expect.stringContaining('The check after the teardown found resources remaining: the teardown has not deleted one resource yet.') });
    }
  });
});

test('reconciles an empty Environment with an apply receipt and no backend state object', async () => {
  await withDestroyPlan(async ({ runner, plan, store }) => {
    await runner.destroyEnvironment(context, plan);
    expect(await readArtifact(store, backendState)).toBeNull();
    expect(await runner.reconcileEnvironmentDestroy(context, plan)).toEqual({ outcome: 'applied' });
  }, false);
});

test('rejects state drift during executor initialization before IAM cleanup', async () => {
  await withDestroyPlan(async ({ runner, plan, setState, execute, reconcileRuntimeIam }) => {
    await runner.verifyEnvironmentDestroyPlan(context, plan);
    execute.mockImplementationOnce(async (args) => {
      expect(args[0]).toBe('init');
      await setState(2);
      return '';
    });
    await expect(runner.destroyEnvironment(context, plan)).rejects.toThrow(/state changed/);
    expect(reconcileRuntimeIam).not.toHaveBeenCalled();
    expect(execute.mock.calls.some(([args]) => args[0] === 'apply')).toBe(false);
  });
});

test('the runner takes the records lock itself for each locking command and leaves none behind, also when the command fails', async () => {
  await withDestroyPlan(async ({ runner, plan, store, execute, setOutcome }) => {
    const lockKey = 'soldeck/org-1/env-1/default.tflock';
    const seen: Array<{ command: string; args: readonly string[]; lock: Record<string, unknown> | null }> = [];
    const original = execute.getMockImplementation()!;
    execute.mockImplementation(async (args, options) => {
      const lock = await readArtifact(store, lockKey);
      seen.push({ command: args[0]!, args, lock: lock ? JSON.parse(lock.bytes.toString()) : null });
      return original(args, options);
    });
    setOutcome('ambiguous');
    await expect(runner.destroyEnvironment(context, plan)).rejects.toThrow();
    const locking = seen.filter(({ command }) => command === 'plan' || command === 'apply');
    expect(locking.map(({ command }) => command)).toContain('apply');
    for (const { args, lock } of locking) {
      expect(args).toContain('-lock=false');
      expect(lock).toMatchObject({ Who: expect.stringMatching(/^soldeck@/), Info: expect.stringMatching(/^Soldeck \(worker \d+\)/) });
    }
    expect(seen.filter(({ command }) => command === 'show').every(({ lock }) => lock === null)).toBe(true);
    // The apply failed (its connection was lost); its lock is still removed once the command has ended.
    expect(await readArtifact(store, lockKey)).toBeNull();
  });
});

// Live: a teardown stopped on a 429 from the project IAM policy read ("Could not inspect project IAM policy … (HTTP 429)")
// after the read's own short retries, before anything was deleted. Inside a started destroy the job cannot run again,
// so the runner waits a minute and runs the IAM step again, a few times, before it stops.
const iamBusy = () => new IamPolicyBusyError('Could not inspect project IAM policy for "project-1" to reconcile '
  + 'roles/cloudsql.instanceUser (HTTP 429). Google Cloud is limiting requests from your account right now (HTTP 429, a per-minute quota), '
  + 'also after trying again for a while. Wait a minute, then try again.');

test('a teardown IAM step Google was too busy for waits a minute and runs again, then the destroy goes on', async () => {
  const sleep = vi.fn(async () => {});
  await withDestroyPlan(async ({ runner, plan, execute, reconcileRuntimeIam }) => {
    reconcileRuntimeIam.mockRejectedValueOnce(iamBusy()).mockRejectedValueOnce(iamBusy());
    await runner.destroyEnvironment(context, plan);
    expect(sleep.mock.calls).toEqual([[TEARDOWN_GOOGLE_BUSY_WAIT_MS, expect.anything()], [TEARDOWN_GOOGLE_BUSY_WAIT_MS, expect.anything()]]);
    // Two busy tries, the pre-apply revoke that worked, and the cleanup after the apply.
    expect(reconcileRuntimeIam).toHaveBeenCalledTimes(4);
    expect(execute.mock.calls.filter(([args]) => args[0] === 'apply')).toHaveLength(1);
  }, true, sleep);
});

test('a teardown IAM step Google stays too busy for stops after the last try, with the message from Google', async () => {
  const sleep = vi.fn(async () => {});
  await withDestroyPlan(async ({ runner, plan, execute, reconcileRuntimeIam }) => {
    reconcileRuntimeIam.mockRejectedValue(iamBusy());
    await expect(runner.destroyEnvironment(context, plan)).rejects.toThrow('(HTTP 429)');
    expect(reconcileRuntimeIam).toHaveBeenCalledTimes(TEARDOWN_GOOGLE_BUSY_RETRIES + 1);
    expect(sleep).toHaveBeenCalledTimes(TEARDOWN_GOOGLE_BUSY_RETRIES);
    expect(execute.mock.calls.some(([args]) => args[0] === 'apply')).toBe(false);
  }, true, sleep);
});

test('a teardown IAM step Google refused is not tried again', async () => {
  const sleep = vi.fn(async () => {});
  await withDestroyPlan(async ({ runner, plan, reconcileRuntimeIam }) => {
    reconcileRuntimeIam.mockRejectedValue(new Error('Could not inspect project IAM policy for "project-1" (HTTP 403).'));
    await expect(runner.destroyEnvironment(context, plan)).rejects.toThrow('(HTTP 403)');
    expect(reconcileRuntimeIam).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  }, true, sleep);
});
