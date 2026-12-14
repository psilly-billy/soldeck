/**
 * A Cloud Scheduler mutation refused as busy ("sync mutate calls cannot be queued", 409 ABORTED,
 * 503 UNAVAILABLE) is retried inside the apply step with a fresh re-read before every retry, and
 * ends as an ordinary failed change (not recovery required) when retries run out.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { StructuralApplyOutcomeUnknownError, type OpenTofuEnvironment, type PlannedResource } from '../packages/core/src/managed-resources';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { artifactJson, readArtifact, structuralPlanKey } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import {
  isTransientSchedulerError, isTransientSchedulerFailure, OpenTofuCommandError, remainderWithinApproved,
} from '../apps/worker/src/structural-transient-retry';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile }));

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-1', resourceId: 'job',
};
const resources: PlannedResource[] = [
  { id: 'job', resourceType: 'job', spec: {
    name: 'nightly', cpuPreset: '1', memoryPreset: '512Mi', command: [], args: [], computeDriver: 'cloud_run',
  } },
];
const backendState = 'soldeck/org-1/env-1/default.tfstate';

const QUEUED = 'Error: Error when reading or editing Job: googleapi: Error 409: sync mutate calls cannot be queued ' +
  'Details: [ { "@type": "type.googleapis.com/google.rpc.ResourceInfo", "resourceName": ' +
  '"projects/example-project/locations/us-central1/jobs/soldeck-abc-nightly" } ] ' +
  'with google_cloud_scheduler_job.schedules["job"], on main.tf line 412, in resource "google_cloud_scheduler_job" "schedules":';

function tofuError(detail: string) {
  return new OpenTofuCommandError(`OpenTofu apply failed: ${detail.slice(0, 700)}`, detail);
}

const schedulerAddress = 'google_cloud_scheduler_job.schedules["job"]';
const accountAddress = 'google_service_account.schedulers["job"]';
const deleteScheduler = {
  address: schedulerAddress, type: 'google_cloud_scheduler_job', mode: 'managed',
  change: { actions: ['delete'], before: { name: 'projects/example-project/locations/us-central1/jobs/soldeck-abc-nightly' } },
};
const deleteAccount = {
  address: accountAddress, type: 'google_service_account', mode: 'managed',
  change: { actions: ['delete'], before: { name: 'projects/example-project/serviceAccounts/nightly-sched@example.iam.gserviceaccount.com' } },
};
const plannedValues = { root_module: { resources: [{
  address: 'google_cloud_run_v2_job.jobs["job"]', mode: 'managed', type: 'google_cloud_run_v2_job',
  values: { name: 'soldeck-abc-nightly' },
}] } };

function planView(changes: unknown[]) {
  return JSON.stringify({ format_version: '1.2', planned_values: plannedValues, resource_changes: changes });
}

const noChanges = JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 0, remove: 0 } });

/**
 * A fake OpenTofu whose live project is a list of the approved changes not yet in effect. `apply`
 * runs the script for each attempt: 'busy' refuses everything, 'partial' applies one change and is
 * then refused, 'ok' applies everything, 'busy-but-applied' applies everything and still reports busy.
 */
async function fixture(script: ('busy' | 'partial' | 'ok' | 'busy-but-applied' | 'denied' | 'exists')[], retries = 4) {
  const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-retry-test-'));
  const store = new InMemoryStructuralArtifactStore();
  let remaining = [deleteAccount, deleteScheduler];
  let serial = 0;
  const advance = async () => {
    const previous = await readArtifact(store, backendState);
    await store.put(backendState, artifactJson({ lineage: 'lineage', serial: ++serial }), previous?.generation ?? '0');
  };
  const attempts = [...script];
  const applied: string[] = [];
  const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
    if (args[0] === 'plan' && args.includes('-detailed-exitcode')) {
      if (remaining.length) throw new Error('OpenTofu plan failed: changes remain');
      return noChanges;
    }
    if (args[0] === 'plan') {
      await writeFile(join(cwd, args.find(arg => arg.startsWith('-out='))!.slice(5)), 'binary plan');
      return noChanges;
    }
    if (args[0] === 'show') {
      if (!args[2]) return JSON.stringify({ format_version: '1.2', values: plannedValues });
      if (args[2] === 'verify.tfplan') {
        return JSON.stringify({ format_version: '1.2', planned_values: plannedValues, resource_changes: [],
          prior_state: { format_version: '1.2', values: plannedValues } });
      }
      return planView(args[2] === 'approved.tfplan' ? [deleteAccount, deleteScheduler] : remaining);
    }
    if (args[0] === 'apply') {
      applied.push(args.at(-1)!);
      const step = attempts.shift() ?? 'busy';
      if (step === 'denied') throw tofuError('Error: Error when reading or editing Job: googleapi: Error 403: PERMISSION_DENIED with google_cloud_scheduler_job.schedules["job"]');
      if (step === 'exists') throw tofuError('Error: Error creating Job: googleapi: Error 409: Job projects/p/locations/l/jobs/x already exists. with google_cloud_scheduler_job.schedules["job"]');
      if (step === 'partial' && remaining.length) {
        remaining = remaining.filter(change => change !== deleteAccount);
        await advance();
        throw tofuError(QUEUED);
      }
      if (step === 'ok' || step === 'busy-but-applied') {
        remaining = [];
        await advance();
        if (step === 'busy-but-applied') throw tofuError(QUEUED);
        return '';
      }
      throw tofuError(QUEUED);
    }
    return '';
  });
  const sleep = vi.fn(async () => {});
  const adapter = new GcpOpenTofuStructuralAdapter({
    stateBucket: 'state', artifactStore: store, workDirectory: root, execute, accessToken: async () => 'token',
    reconcileRuntimeIam: async () => {}, sleep, transientRetryDelaysMs: Array.from({ length: retries }, (_, i) => (i + 1) * 1000),
  });
  const { planRef } = await adapter.planEnvironment(environment, resources);
  const journal = async () => JSON.parse((await readArtifact(store, structuralPlanKey(environment, planRef) + '/apply.json'))!.bytes.toString());
  return {
    adapter, planRef, execute, sleep, applied, journal,
    remaining: () => remaining,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function withFixture(script: Parameters<typeof fixture>[0], test: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture(script);
  try {
    await test(f);
  } finally {
    await f.cleanup();
  }
}

describe('transient Cloud Scheduler errors', () => {
  it('classifies the busy family and nothing else', () => {
    expect(isTransientSchedulerError(QUEUED)).toBe(true);
    expect(isTransientSchedulerError('Error when reading or editing Job: googleapi: Error 409: The operation was aborted. with google_cloud_scheduler_job.schedules["job"]')).toBe(true);
    expect(isTransientSchedulerError('Error updating Job: googleapi: Error 503: The service is currently unavailable. with google_cloud_scheduler_job.schedules["job"]')).toBe(true);
    // A real conflict, a refusal, or a busy answer from some other resource is not retried.
    expect(isTransientSchedulerError('Error creating Job: googleapi: Error 409: Job already exists. with google_cloud_scheduler_job.schedules["job"]')).toBe(false);
    expect(isTransientSchedulerError('Error 403: PERMISSION_DENIED with google_cloud_scheduler_job.schedules["job"]')).toBe(false);
    expect(isTransientSchedulerError('Error 409: aborted with google_cloud_run_v2_service.services["api"]')).toBe(false);
    expect(isTransientSchedulerError('Error 400: invalid schedule with google_cloud_scheduler_job.schedules["job"]')).toBe(false);
  });

  it('retries only when every error OpenTofu reported is transient', () => {
    expect(isTransientSchedulerFailure(tofuError(QUEUED))).toBe(true);
    expect(isTransientSchedulerFailure(tofuError(`${QUEUED} Error: Error creating Secret: googleapi: Error 403: denied`))).toBe(false);
    expect(isTransientSchedulerFailure(new Error('OpenTofu apply failed.'))).toBe(false);
    // The classification reads the full CLI output, not the truncated message.
    const long = tofuError(`Error: Error when reading or editing Job: googleapi: Error 409: aborted ${'x'.repeat(800)} with google_cloud_scheduler_job.schedules["job"]`);
    expect(long.message).not.toContain('google_cloud_scheduler_job');
    expect(isTransientSchedulerFailure(long)).toBe(true);
  });

  it('only retries changes the operator approved', () => {
    const approved = JSON.parse(planView([deleteAccount, deleteScheduler]));
    expect(remainderWithinApproved(approved, [deleteScheduler])).toBe(true);
    expect(remainderWithinApproved(approved, [{ ...deleteScheduler, change: { actions: ['update'] } }])).toBe(false);
    expect(remainderWithinApproved(approved, [{ ...deleteScheduler, address: 'google_storage_bucket.buckets["b"]' }])).toBe(false);
  });
});

describe('structural apply refused by a busy Cloud Scheduler', () => {
  it('retries after a re-read and succeeds', () => withFixture(['busy', 'ok'], async ({ adapter, planRef, applied, sleep, journal }) => {
    await expect(adapter.applyEnvironment(environment, planRef)).resolves.toEqual({ nativeName: 'nightly' });
    expect(applied).toEqual(['approved.tfplan', 'transient-retry.tfplan']);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(1000, expect.any(AbortSignal));
    expect((await journal()).phase).toBe('complete');
  }));

  it('does not send the mutation again when the re-read shows it already took effect', () =>
    withFixture(['busy-but-applied'], async ({ adapter, planRef, applied, journal }) => {
      await expect(adapter.applyEnvironment(environment, planRef)).resolves.toEqual({ nativeName: 'nightly' });
      expect(applied).toEqual(['approved.tfplan']);
      expect((await journal()).phase).toBe('complete');
    }));

  it('ends as a plain retryable failure when retries run out and nothing was applied', () =>
    withFixture([], async ({ adapter, planRef, applied, sleep, journal }) => {
      const error = await adapter.applyEnvironment(environment, planRef).catch(failure => failure);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(StructuralApplyOutcomeUnknownError);
      expect(error.message).toBe('Cloud Scheduler was busy and refused the change after 5 attempts. ' +
        'Nothing was changed in Google Cloud, so nothing is half-applied. Retry the change.');
      expect(applied).toHaveLength(5);
      expect(sleep).toHaveBeenCalledTimes(4);
      expect(await journal()).toMatchObject({ phase: 'apply_started', executorStatus: 'finished' });
    }));

  it('says what was applied when retries run out after part of the change took effect', () =>
    withFixture(['partial'], async ({ adapter, planRef, remaining }) => {
      const error = await adapter.applyEnvironment(environment, planRef).catch(failure => failure);
      expect(error).not.toBeInstanceOf(StructuralApplyOutcomeUnknownError);
      expect(remaining()).toEqual([deleteScheduler]);
      expect(error.message).toBe('Cloud Scheduler was busy and refused part of the change after 5 attempts. ' +
        'Applied: delete Service Account nightly-sched@example.iam.gserviceaccount.com. ' +
        'Not applied yet: delete Scheduler job soldeck-abc-nightly. ' +
        'Retry the change to finish it; what was already applied is not repeated.');
    }));

  it.each(['denied', 'exists'] as const)('does not retry a non-transient error (%s)', step =>
    withFixture([step], async ({ adapter, planRef, applied, sleep }) => {
      await expect(adapter.applyEnvironment(environment, planRef)).rejects.toBeInstanceOf(StructuralApplyOutcomeUnknownError);
      expect(applied).toEqual(['approved.tfplan']);
      expect(sleep).not.toHaveBeenCalled();
    }));

  it('stops retrying when a retry hits a non-transient error', () =>
    withFixture(['busy', 'denied'], async ({ adapter, planRef, applied }) => {
      await expect(adapter.applyEnvironment(environment, planRef)).rejects.toMatchObject({
        recoveryReason: expect.stringContaining('PERMISSION_DENIED'),
      });
      expect(applied).toHaveLength(2);
    }));
});
