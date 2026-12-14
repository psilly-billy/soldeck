/**
 * What the worker hands OpenTofu for an edited Job or Bucket, and the plan
 * guard that refuses to recreate a Bucket or Job.
 */
import { describe, expect, it } from 'vitest';
import type { OpenTofuEnvironment, PlannedResource } from '../packages/core/src/managed-resources';
import { assertNoWorkloadOrBucketReplacement, parseOpenTofuPlan } from '../apps/worker/src/opentofu-plan-checks';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-1', resourceId: 'job',
};

const plainJob: PlannedResource = { id: 'job', resourceType: 'job', spec: {
  name: 'report', cpuPreset: '1', memoryPreset: '512Mi', command: [], args: [], computeDriver: 'cloud_run',
} };
const plainBucket: PlannedResource = { id: 'bucket', resourceType: 'bucket', spec: {
  name: 'media', storageClass: 'STANDARD', boundWorkloads: [],
} };

describe('Plan input for an edited Job or Bucket', () => {
  it('passes Job variables, retries and the task timeout', () => {
    const edited: PlannedResource = { ...plainJob, spec: {
      ...plainJob.spec, schedule: '0 2 * * *', env: [{ name: 'MODE', value: 'full' }], maxRetries: 0, taskTimeoutSeconds: 900,
    } };
    expect(buildOpenTofuVariables(environment, [edited]).jobs.job).toMatchObject({
      name: 'report', schedule: '0 2 * * *', env: [{ name: 'MODE', value: 'full' }], max_retries: 0, task_timeout: '900s',
    });
  });

  it('passes Bucket labels, versioning, lifecycle rules and public access prevention', () => {
    const edited: PlannedResource = { ...plainBucket, spec: {
      ...plainBucket.spec, labels: { team: 'web' }, versioning: true, publicAccessPrevention: 'inherited',
      lifecycle: { deleteAfterDays: 30, noncurrentVersionsToKeep: 3 },
    } };
    expect(buildOpenTofuVariables(environment, [edited]).buckets.bucket).toEqual({
      name: 'media', storage_class: 'STANDARD', bound_workloads: [], labels: { team: 'web' }, versioning: true,
      public_access_prevention: 'inherited', lifecycle_delete_after_days: 30, lifecycle_noncurrent_versions_to_keep: 3,
    });
    // Versioning turned off is sent as false, so OpenTofu turns it off rather than leaving it alone.
    expect(buildOpenTofuVariables(environment, [{ ...plainBucket, spec: { ...plainBucket.spec, versioning: false } }])
      .buckets.bucket).toMatchObject({ versioning: false });
  });

  it('leaves every new field out at its default, so resources that never set them plan as before', () => {
    const variables = buildOpenTofuVariables(environment, [plainJob, plainBucket]);
    for (const key of ['env', 'max_retries', 'task_timeout']) expect(variables.jobs.job).not.toHaveProperty(key);
    expect(variables.buckets.bucket).toEqual({ name: 'media', storage_class: 'STANDARD', bound_workloads: [] });
    const enforced = buildOpenTofuVariables(environment, [{ ...plainBucket, spec: {
      ...plainBucket.spec, publicAccessPrevention: 'enforced', labels: {},
    } }]);
    expect(enforced.buckets.bucket).toEqual({ name: 'media', storage_class: 'STANDARD', bound_workloads: [] });
  });

  it('refuses a plan that would recreate a Bucket or a Job, and allows in-place updates', () => {
    const events = (action: string, key: string, type: string) => [
      JSON.stringify({ type: 'planned_change', change: { action, resource: {
        addr: `${type}.this["${key}"]`, resource_type: type, resource_key: key, resource_name: 'this',
      } } }),
      JSON.stringify({ type: 'change_summary', changes: { add: 1, change: 0, remove: 1 } }),
    ].join('\n');
    const lines = (stdout: string) => parseOpenTofuPlan(stdout, [plainJob, plainBucket]).planOutput.split('\n');

    expect(() => assertNoWorkloadOrBucketReplacement(lines(events('replace', 'bucket', 'google_storage_bucket'))))
      .toThrow('would delete and recreate the bucket media, losing its objects');
    expect(() => assertNoWorkloadOrBucketReplacement(lines(events('replace', 'job', 'google_cloud_run_v2_job'))))
      .toThrow('would delete and recreate the Job report');
    expect(() => assertNoWorkloadOrBucketReplacement(lines(events('update', 'bucket', 'google_storage_bucket')))).not.toThrow();
    // Replacing something else (a Scheduler job's trigger) is not a Bucket or Job replacement.
    expect(() => assertNoWorkloadOrBucketReplacement(lines(events('replace', 'job', 'google_cloud_scheduler_job')))).not.toThrow();
  });
});
