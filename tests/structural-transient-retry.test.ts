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
  explainRefusedApply, isDefinitiveRefusal, isTransientSchedulerError, isTransientSchedulerFailure, OpenTofuCommandError, remainderWithinApproved,
} from '../apps/worker/src/structural-transient-retry';
import { mapTofuCommandError } from '../apps/worker/src/tofu-command';
import type { TofuPlanView } from '../packages/gcp/src/structural-apply-recovery';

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

/** What OpenTofu and Cloud Scheduler answered on a real project for a schedule Cloud Scheduler does not accept ("99 99 * * *"). */
const REFUSED_SCHEDULE = 'Error: Error creating Job: googleapi: Error 400: The provided schedule or timezone are invalid. ' +
  'with google_cloud_scheduler_job.schedules["job"], on main.tf line 460, in resource "google_cloud_scheduler_job" "schedules": ' +
  '460: resource "google_cloud_scheduler_job" "schedules" {';

/**
 * A rate limit the provider still reported after its own retries, in the shape Google documents for
 * Cloud Storage and other older JSON APIs: HTTP 403 with the reason rateLimitExceeded (or
 * userRateLimitExceeded), which the Go client prints as "googleapi: Error 403: <message>, <reason>".
 * The 429 is the answer Cloud Storage gave on a real project to too many writes to one object.
 */
const RATE_LIMITED_403 = 'Error: Error deleting Job: googleapi: Error 403: The project exceeded the rate limit for CloudScheduler and project., ' +
  'rateLimitExceeded with google_cloud_scheduler_job.schedules["job"], on main.tf line 460, in resource "google_cloud_scheduler_job" "schedules":';
const RATE_LIMITED_429 = 'Error: Error deleting Job: googleapi: Error 429: The object example/state exceeded the rate limit for object mutation ' +
  'operations (create, update, and delete). Please reduce your request rate. See https://cloud.google.com/storage/docs/gcs429., rateLimitExceeded ' +
  'with google_cloud_scheduler_job.schedules["job"], on main.tf line 460, in resource "google_cloud_scheduler_job" "schedules":';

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
async function fixture(script: ('busy' | 'partial' | 'ok' | 'busy-but-applied' | 'denied' | 'refused' | 'exists' | 'refused-partial' | 'limited-partial' | 'limited-429')[], retries = 4) {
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
      if (step === 'refused') throw tofuError('Error: Error deleting Job: googleapi: Error 403: PERMISSION_DENIED with google_cloud_scheduler_job.schedules["job"]');
      if (step === 'exists') throw tofuError('Error: Error creating Job: googleapi: Error 409: Job projects/p/locations/l/jobs/x already exists. with google_cloud_scheduler_job.schedules["job"]');
      if (step === 'limited-partial' || step === 'limited-429') {
        remaining = remaining.filter(change => change !== deleteAccount);
        await advance();
        throw tofuError(step === 'limited-429' ? RATE_LIMITED_429 : RATE_LIMITED_403);
      }
      if (step === 'refused-partial') {
        remaining = remaining.filter(change => change !== deleteAccount);
        await advance();
        throw tofuError(REFUSED_SCHEDULE);
      }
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

  it('does not retry a conflict, and verifies it as an interrupted apply: the resource may exist already', () =>
    withFixture(['exists'], async ({ adapter, planRef, applied, sleep }) => {
      await expect(adapter.applyEnvironment(environment, planRef)).rejects.toBeInstanceOf(StructuralApplyOutcomeUnknownError);
      expect(applied).toEqual(['approved.tfplan']);
      expect(sleep).not.toHaveBeenCalled();
    }));

  it('verifies a refusal of a read back (not of the request) as an interrupted apply: Google may hold what OpenTofu does not', () =>
    withFixture(['denied'], async ({ adapter, planRef, applied, sleep }) => {
      await expect(adapter.applyEnvironment(environment, planRef)).rejects.toBeInstanceOf(StructuralApplyOutcomeUnknownError);
      expect(applied).toEqual(['approved.tfplan']);
      expect(sleep).not.toHaveBeenCalled();
    }));

  it('does not retry a refusal of the request, and ends as a plain failure when a fresh plan shows nothing was changed', () =>
    withFixture(['refused'], async ({ adapter, planRef, applied, sleep, remaining }) => {
      const error = await adapter.applyEnvironment(environment, planRef).catch(failure => failure);
      expect(error).not.toBeInstanceOf(StructuralApplyOutcomeUnknownError);
      expect(remaining()).toEqual([deleteAccount, deleteScheduler]);
      expect(error.message).toBe('Google Cloud refused to delete Scheduler job soldeck-abc-nightly: PERMISSION_DENIED. ' +
        'Nothing was changed in Google Cloud, so nothing is half-applied. Fix what Google Cloud refused, then save the change again.');
      expect(applied).toEqual(['approved.tfplan']);
      expect(sleep).not.toHaveBeenCalled();
    }));

  it('says what was applied when Google refuses the rest of the change for certain, instead of asking for recovery', () =>
    withFixture(['refused-partial'], async ({ adapter, planRef, applied, sleep, remaining, journal }) => {
      const error = await adapter.applyEnvironment(environment, planRef).catch(failure => failure);
      expect(error).not.toBeInstanceOf(StructuralApplyOutcomeUnknownError);
      expect(remaining()).toEqual([deleteScheduler]);
      expect(error.message).toBe('Google Cloud refused to delete Scheduler job soldeck-abc-nightly: The provided schedule or timezone are invalid. ' +
        'Applied: delete Service Account nightly-sched@example.iam.gserviceaccount.com. Not applied: delete Scheduler job soldeck-abc-nightly. ' +
        'Fix what Google Cloud refused, then save the change again. What was already applied stays applied and is not done again.');
      expect(applied).toEqual(['approved.tfplan']);
      expect(sleep).not.toHaveBeenCalled();
      expect(await journal()).toMatchObject({ executorStatus: 'finished' });
    }));

  it('tells the person to wait and save again when a rate limit (403 rateLimitExceeded) stopped the rest of the change', () =>
    withFixture(['limited-partial'], async ({ adapter, planRef, applied, sleep, remaining }) => {
      const error = await adapter.applyEnvironment(environment, planRef).catch(failure => failure);
      expect(error).not.toBeInstanceOf(StructuralApplyOutcomeUnknownError);
      expect(remaining()).toEqual([deleteScheduler]);
      expect(error.message).toBe('Google Cloud asked Soldeck to slow down (a rate limit) when it tried to delete Scheduler job ' +
        'soldeck-abc-nightly: The project exceeded the rate limit for CloudScheduler and project., rateLimitExceeded. ' +
        'Applied: delete Service Account nightly-sched@example.iam.gserviceaccount.com. Not applied: delete Scheduler job soldeck-abc-nightly. ' +
        'Wait a minute, then save the change again. What was already applied stays applied and is not done again.');
      expect(error.message).not.toContain('Fix what Google Cloud refused');
      expect(applied).toEqual(['approved.tfplan']);
      expect(sleep).not.toHaveBeenCalled();
    }));

  it('treats a 429 the same way instead of asking for recovery', () =>
    withFixture(['limited-429'], async ({ adapter, planRef }) => {
      const error = await adapter.applyEnvironment(environment, planRef).catch(failure => failure);
      expect(error).not.toBeInstanceOf(StructuralApplyOutcomeUnknownError);
      expect(error.message.startsWith('Google Cloud asked Soldeck to slow down (a rate limit) when it tried')).toBe(true);
      expect(error.message).toContain('Wait a minute, then save the change again. What was already applied stays applied and is not done again.');
    }));

  it('stops retrying when a retry hits a non-transient error', () =>
    withFixture(['busy', 'denied'], async ({ adapter, planRef, applied }) => {
      await expect(adapter.applyEnvironment(environment, planRef)).rejects.toMatchObject({
        recoveryReason: expect.stringContaining('PERMISSION_DENIED'),
      });
      expect(applied).toHaveLength(2);
    }));
});

describe('which failures count as Google refusing the request itself', () => {
  type Change = NonNullable<TofuPlanView['resource_changes']>[number];
  const create = (type: string, name: string, key: string, shown: string): Change => ({
    address: `${type}.${name}["${key}"]`, mode: 'managed', type, name, index: key,
    change: { actions: ['create'], before: null, after: { name: shown }, after_unknown: {} },
  } as unknown as Change);
  const describeChange = (change: Change) =>
    `${change.change.actions.join('/')} ${change.type} ${(change.change.after as { name?: string } | null)?.name ?? ''}`.trim();
  // As the CLI prints a failed apply; mapTofuCommandError puts Soldeck's plain sentence first when it knows the refusal.
  const tofuFailure = (stderr: string) => mapTofuCommandError(['apply', '-auto-approve'], Object.assign(new Error('exit 1'), { code: 1, stderr, stdout: '' }));
  const account = create('google_service_account', 'runtime', 'job/j1', 'sdw-abc');
  const job = create('google_cloud_run_v2_job', 'jobs', 'j1', 'report');
  const service = create('google_cloud_run_v2_service', 'services', 's1', 'api');
  const grant = create('google_cloud_run_v2_service_iam_member', 'public_invoker', 's1', 'api');

  // The provider's texts (provider google 7.21): Google accepted the create and returned an operation,
  // then following the operation was rate limited or refused. The provider forgets the id then, so the
  // job can exist in Google Cloud and not in OpenTofu's records, and a fresh plan still says "create".
  it('sends a failure while waiting for an accepted create to recovery, 429 or 403', async () => {
    const waited429 = tofuFailure('Error: Error waiting to create Job: error while retrieving operation: googleapi: Error 429: '
      + "Quota exceeded for quota metric 'Read requests' and limit 'Read requests per minute' of service 'run.googleapis.com'., rateLimitExceeded\n"
      + '  with google_cloud_run_v2_job.jobs["j1"],\n  on main.tf line 333, in resource "google_cloud_run_v2_job" "jobs":\n');
    const waited403 = tofuFailure('Error: Error waiting to create Service: error while retrieving operation: googleapi: Error 403: '
      + "Permission 'run.operations.get' denied on resource 'projects/p/locations/r/operations/x' (or resource may not exist).\n"
      + '  with google_cloud_run_v2_service.services["s1"],\n');
    expect(isDefinitiveRefusal(waited429)).toBe(false);
    expect(isDefinitiveRefusal(waited403)).toBe(false);
    // The same refusal on the create request itself made nothing.
    expect(isDefinitiveRefusal(tofuFailure('Error: Error creating Job: googleapi: Error 429: Quota exceeded., rateLimitExceeded\n'
      + '  with google_cloud_run_v2_job.jobs["j1"],\n'))).toBe(true);
    // One block on the request and one while waiting: the whole failure goes to recovery.
    expect(isDefinitiveRefusal(tofuFailure('Error: Error creating Job: googleapi: Error 400: bad.\n  with google_cloud_run_v2_job.jobs["j1"],\n'
      + 'Error: Error waiting to create Service: error while retrieving operation: googleapi: Error 403: denied.\n'
      + '  with google_cloud_run_v2_service.services["s1"],\n'))).toBe(false);
  });

  it("keeps Soldeck's plain sentence for a known refusal, with what was and was not applied", async () => {
    // Domain restricted sharing refusing the allUsers grant of a Public service.
    const error = tofuFailure('Error: Error applying IAM policy for cloudrunv2 service "projects/p/locations/r/services/api": '
      + 'Error setting IAM policy for cloudrunv2 service "projects/p/locations/r/services/api": googleapi: Error 400: '
      + 'One or more users named in the policy do not belong to a permitted customer, perhaps due to an organization policy.\n'
      + '  with google_cloud_run_v2_service_iam_member.public_invoker["s1"],\n  on main.tf line 309, in resource "google_cloud_run_v2_service_iam_member" "public_invoker":\n');
    expect(isDefinitiveRefusal(error)).toBe(true);
    const outcome = await explainRefusedApply({ resource_changes: [service, grant] } as TofuPlanView, error, {
      readRemaining: async () => ({ resource_changes: [grant] }) as TofuPlanView, describe: describeChange,
    });
    expect(outcome).toEqual({ outcome: 'failed', attempts: 1, message:
      'Google Cloud refused to create google_cloud_run_v2_service_iam_member api. Google Cloud refused to make the service Public: an organization policy '
      + '(domain restricted sharing) does not allow access for anyone on the internet. Choose Authenticated instead, or ask your organization administrator. '
      + 'Applied: create google_cloud_run_v2_service api. Not applied: create google_cloud_run_v2_service_iam_member api. '
      + 'Fix what Google Cloud refused, then save the change again. What was already applied stays applied and is not done again.' });
  });

  it('says to make room, not to wait, when a quota is full', async () => {
    // IAM answers 429 rateLimitExceeded when the project has its maximum number of service accounts.
    const error = tofuFailure('Error: Error creating service account: googleapi: Error 429: Maximum number of service accounts on project reached., rateLimitExceeded\n'
      + '  with google_service_account.runtime["job/j1"],\n');
    expect(isDefinitiveRefusal(error)).toBe(true);
    const outcome = await explainRefusedApply({ resource_changes: [account, job] } as TofuPlanView, error, {
      readRemaining: async () => ({ resource_changes: [account, job] }) as TofuPlanView, describe: describeChange,
    });
    const message = (outcome as { message: string }).message;
    expect(message).toBe('A Google Cloud quota is full, so Google Cloud refused to create google_service_account sdw-abc: '
      + 'Maximum number of service accounts on project reached., rateLimitExceeded. Nothing was changed in Google Cloud, so nothing is half-applied. '
      + 'Delete what you no longer need of that kind, or ask Google Cloud for a higher quota (IAM & Admin, Quotas), then save the change again.');
    expect(message).not.toContain('Wait a minute');
  });

  it('says to delete again, not to save, when a deletion was refused', async () => {
    const remove = { ...account, change: { ...account.change, actions: ['delete'], before: { name: 'sdw-abc' }, after: null } } as unknown as Change;
    const error = tofuFailure('Error: Error deleting service account: googleapi: Error 400: Precondition check failed.\n  with google_service_account.runtime["job/j1"],\n');
    const outcome = await explainRefusedApply({ resource_changes: [remove] } as TofuPlanView, error, {
      readRemaining: async () => ({ resource_changes: [remove] }) as TofuPlanView, describe: describeChange, deleting: true,
    });
    expect((outcome as { message: string }).message).toMatch(/Fix what Google Cloud refused, then delete it again\.$/);
  });
});
