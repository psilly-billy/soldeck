/**
 * Round 12, item 13: core rules for editing a Managed Job or Bucket. Field validation (same limits
 * as create), reserved labels, which changes are risky and need confirmation, and no-op
 * detection.
 */
import { describe, expect, it } from 'vitest';
import {
  assertEditRisksConfirmed, bucketEditRisks, EditConfirmationRequiredError, jobEditRisks, parseConfirmedRisks, sameManagedSpec,
} from '../packages/core/src/managed-edits';
import {
  BUCKET_LIMITS, isReservedLabelKey, JOB_LIMITS, jobEnvVarNameProblem, parseBucketSpec, parseJobSpec,
} from '../packages/core/src/managed-extras';
import { ConfirmationRequiredError } from '../packages/core/src/managed-resources';

const job = { name: 'report', command: [], args: [], cpuPreset: '1', memoryPreset: '512Mi' };
const bucket = { name: 'media', storageClass: 'STANDARD', boundWorkloads: [] };

describe('Job fields', () => {
  it('accepts variables, retries and a task timeout within the limits', () => {
    expect(parseJobSpec({
      ...job, env: [{ name: 'MODE', value: 'full' }, { name: '_x', value: '' }], maxRetries: JOB_LIMITS.maxRetries.max,
      taskTimeoutSeconds: JOB_LIMITS.taskTimeoutSeconds.max,
    })).toMatchObject({ env: [{ name: 'MODE', value: 'full' }, { name: '_x', value: '' }], maxRetries: 10, taskTimeoutSeconds: 86400 });
    expect(parseJobSpec({ ...job, maxRetries: 0, taskTimeoutSeconds: 1 })).toMatchObject({ maxRetries: 0, taskTimeoutSeconds: 1 });
  });

  it('leaves out empty settings, so an old Job spec and a form that sends defaults compare equal', () => {
    const parsed = parseJobSpec({ ...job, env: [] });
    expect(parsed).not.toHaveProperty('env');
    expect(parsed).not.toHaveProperty('maxRetries');
    expect(sameManagedSpec(parsed, parseJobSpec(job))).toBe(true);
  });

  it.each([
    ['too many retries', { maxRetries: 11 }], ['negative retries', { maxRetries: -1 }], ['fractional retries', { maxRetries: 1.5 }],
    ['a zero timeout', { taskTimeoutSeconds: 0 }], ['a timeout over 24 hours', { taskTimeoutSeconds: 86401 }],
    ['a reserved variable', { env: [{ name: 'PORT', value: '1' }] }],
    ['a Cloud Run prefix', { env: [{ name: 'CLOUD_RUN_X', value: '1' }] }],
    ['a Soldeck prefix', { env: [{ name: 'SOLDECK_TOKEN', value: '1' }] }],
    ['a bad name', { env: [{ name: 'A-B', value: '1' }] }],
    ['a duplicate name', { env: [{ name: 'A', value: '1' }, { name: 'A', value: '2' }] }],
    ['an oversized value', { env: [{ name: 'A', value: 'x'.repeat(JOB_LIMITS.maxEnvValueBytes + 1) }] }],
    ['a NUL byte', { env: [{ name: 'A', value: 'a\0b' }] }],
    ['too many variables', { env: Array.from({ length: 101 }, (_, index) => ({ name: 'V' + index, value: '' })) }],
    ['a non-list env', { env: { A: '1' } }],
  ])('refuses %s', (_label, change) => {
    expect(() => parseJobSpec({ ...job, ...change })).toThrow();
  });

  it('names reserved variables', () => {
    expect(jobEnvVarNameProblem('K_SERVICE')).toBeTruthy();
    expect(jobEnvVarNameProblem('DATABASE_URL')).toBeNull();
  });
});

describe('Bucket fields', () => {
  it('accepts labels, versioning, lifecycle rules and public access prevention', () => {
    expect(parseBucketSpec({
      ...bucket, labels: { team: 'web', cost_center: '' }, versioning: true, publicAccessPrevention: 'inherited',
      lifecycle: { deleteAfterDays: BUCKET_LIMITS.deleteAfterDays.max, noncurrentVersionsToKeep: 1 },
    })).toEqual({
      ...bucket, labels: { cost_center: '', team: 'web' }, versioning: true, publicAccessPrevention: 'inherited',
      lifecycle: { deleteAfterDays: 3650, noncurrentVersionsToKeep: 1 },
    });
  });

  it('stores defaults as absent, but keeps versioning false once it was set', () => {
    expect(parseBucketSpec({ ...bucket, labels: {}, versioning: false, publicAccessPrevention: 'enforced', lifecycle: {} })).toEqual(bucket);
    // Turning versioning off must reach OpenTofu as false, not as "not managed".
    expect(parseBucketSpec({ ...bucket, versioning: false }, { versioning: true })).toMatchObject({ versioning: false });
    // A form that does not send versioning keeps what the Bucket has.
    expect(parseBucketSpec(bucket, { versioning: true })).toMatchObject({ versioning: true });
  });

  it('refuses reserved labels', () => {
    for (const key of ['soldeck-system', 'soldeck', 'goog-managed-by', 'managed-by']) {
      expect(isReservedLabelKey(key)).toBe(true);
      expect(() => parseBucketSpec({ ...bucket, labels: { [key]: 'x' } })).toThrow(/reserved|Soldeck|Google/i);
    }
    expect(isReservedLabelKey('team')).toBe(false);
  });

  it.each([
    ['an uppercase key', { labels: { Team: 'x' } }], ['an uppercase value', { labels: { team: 'X' } }],
    ['a key starting with a digit', { labels: { '1team': 'x' } }], ['a list of labels', { labels: ['team'] }],
    ['a non-string value', { labels: { team: 1 } }],
    ['too many labels', { labels: Object.fromEntries(Array.from({ length: 33 }, (_, index) => ['l' + index, ''])) }],
    ['non-boolean versioning', { versioning: 'true' }], ['an unknown prevention value', { publicAccessPrevention: 'unspecified' }],
    ['a zero-day rule', { lifecycle: { deleteAfterDays: 0 } }], ['a rule over ten years', { lifecycle: { deleteAfterDays: 3651 } }],
    ['an unknown lifecycle field', { lifecycle: { ageDays: 3 } }],
    ['too many noncurrent versions', { versioning: true, lifecycle: { noncurrentVersionsToKeep: 101 } }],
    ['a noncurrent rule without versioning', { lifecycle: { noncurrentVersionsToKeep: 2 } }],
  ])('refuses %s', (_label, change) => {
    expect(() => parseBucketSpec({ ...bucket, ...change })).toThrow();
  });
});

describe('Risky edits', () => {
  const versioned = parseBucketSpec({ ...bucket, versioning: true });

  it('turning off public access prevention is risky, keeping it off is not', () => {
    const inherited = parseBucketSpec({ ...bucket, publicAccessPrevention: 'inherited' });
    expect(bucketEditRisks(inherited, [parseBucketSpec(bucket)])).toEqual(['disable_public_access_prevention']);
    expect(bucketEditRisks(inherited, [])).toEqual(['disable_public_access_prevention']);
    expect(bucketEditRisks(inherited, [inherited, inherited])).toEqual([]);
    // A failed edit left the cloud enforced: still risky.
    expect(bucketEditRisks(inherited, [inherited, parseBucketSpec(bucket)])).toEqual(['disable_public_access_prevention']);
  });

  it('disabling versioning is risky, enabling it is not', () => {
    expect(bucketEditRisks(parseBucketSpec({ ...bucket, versioning: false }, versioned), [versioned])).toEqual(['disable_versioning']);
    expect(bucketEditRisks(versioned, [parseBucketSpec(bucket)])).toEqual([]);
  });

  it('adding or tightening a delete rule is risky, loosening or removing one is not', () => {
    const rule = (deleteAfterDays?: number, noncurrentVersionsToKeep?: number) => parseBucketSpec({
      ...bucket, versioning: true, lifecycle: { deleteAfterDays, noncurrentVersionsToKeep },
    });
    expect(bucketEditRisks(rule(30), [versioned])).toEqual(['lifecycle_deletes_objects']);
    expect(bucketEditRisks(rule(10), [rule(30)])).toEqual(['lifecycle_deletes_objects']);
    expect(bucketEditRisks(rule(60), [rule(30)])).toEqual([]);
    expect(bucketEditRisks(versioned, [rule(30, 3)])).toEqual([]);
    expect(bucketEditRisks(rule(undefined, 1), [rule(undefined, 3)])).toEqual(['lifecycle_deletes_noncurrent_versions']);
    // A brand-new bucket has nothing to delete.
    expect(bucketEditRisks(rule(1, 1), [])).toEqual([]);
  });

  it('removing a schedule is risky, adding or changing one is not', () => {
    const scheduled = parseJobSpec({ ...job, schedule: '0 2 * * *' });
    expect(jobEditRisks(parseJobSpec(job), [scheduled])).toEqual(['remove_schedule']);
    expect(jobEditRisks(parseJobSpec({ ...job, schedule: '0 3 * * *' }), [scheduled])).toEqual([]);
    expect(jobEditRisks(scheduled, [parseJobSpec(job)])).toEqual([]);
  });

  it('requires every risk to be confirmed, public access prevention included, with no role check', () => {
    expect(() => assertEditRisksConfirmed(['remove_schedule'], new Set())).toThrow(EditConfirmationRequiredError);
    try {
      assertEditRisksConfirmed(['disable_versioning', 'remove_schedule'], new Set(['remove_schedule']));
    } catch (error) {
      expect(error).toBeInstanceOf(ConfirmationRequiredError);
      expect((error as EditConfirmationRequiredError).risks).toEqual(['disable_versioning']);
    }
    expect(() => assertEditRisksConfirmed(['remove_schedule'], new Set(['remove_schedule']))).not.toThrow();
    const pap = new Set(['disable_public_access_prevention'] as const);
    expect(() => assertEditRisksConfirmed([...pap], new Set())).toThrow(EditConfirmationRequiredError);
    expect(() => assertEditRisksConfirmed([...pap], pap)).not.toThrow();
  });

  it('parses confirmed risk ids and refuses unknown ones', () => {
    expect(parseConfirmedRisks(undefined)).toEqual(new Set());
    expect(parseConfirmedRisks(['remove_schedule'])).toEqual(new Set(['remove_schedule']));
    expect(() => parseConfirmedRisks(['everything'])).toThrow(ConfirmationRequiredError);
    expect(() => parseConfirmedRisks('remove_schedule')).toThrow(ConfirmationRequiredError);
  });
});

describe('No-op edits', () => {
  it('compares specs regardless of key order and absent fields', () => {
    expect(sameManagedSpec({ a: 1, b: { c: 2, d: undefined } }, { b: { c: 2 }, a: 1 })).toBe(true);
    expect(sameManagedSpec({ env: [{ name: 'A', value: '1' }] }, { env: [{ value: '1', name: 'A' }] })).toBe(true);
    expect(sameManagedSpec({ env: [{ name: 'A' }, { name: 'B' }] }, { env: [{ name: 'B' }, { name: 'A' }] })).toBe(false);
    expect(sameManagedSpec({ labels: { team: 'web' } }, { labels: { team: 'api' } })).toBe(false);
  });
});
