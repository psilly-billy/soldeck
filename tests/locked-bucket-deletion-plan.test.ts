import { describe, expect, it } from 'vitest';
import { assertNoLockedBucketDeletion } from '../apps/worker/src/opentofu-plan-checks';

// A managed bucket is deleted with force_destroy = true. With a locked retention policy Google Cloud
// refuses the files still under retention, so the deletion must be refused while planning, before
// OpenTofu deletes any file. The values are shaped as `tofu show -json` prints a google_storage_bucket:
// `retention_policy` is a list of one block with `is_locked` and `retention_period`.

function bucket(locked: boolean | null) {
  return {
    name: 'shop-archive', force_destroy: true, location: 'US',
    retention_policy: locked === null ? [] : [{ is_locked: locked, retention_period: 2592000 }],
  };
}

function plan(values: unknown, actions: string[]) {
  return {
    resource_changes: [{
      address: 'google_storage_bucket.buckets["shop-archive"]', type: 'google_storage_bucket', mode: 'managed',
      change: { actions, before: values },
    }],
  };
}

describe('deleting a bucket with a locked retention policy', () => {
  it('refuses a saved plan that deletes or replaces it', () => {
    expect(() => assertNoLockedBucketDeletion(plan(bucket(true), ['delete']), true))
      .toThrow('The bucket shop-archive has a locked retention policy.');
    expect(() => assertNoLockedBucketDeletion(plan(bucket(true), ['delete', 'create']), true)).toThrow('Nothing was deleted.');
  });

  it('refuses a teardown without a saved plan when the state holds a locked bucket', () => {
    const state = { values: { root_module: { resources: [{ type: 'google_storage_bucket', values: bucket(true) }] } } };
    expect(() => assertNoLockedBucketDeletion(state, false)).toThrow('locked retention policy');
  });

  it('allows an unlocked policy, no policy, and a locked bucket that is only updated', () => {
    expect(() => assertNoLockedBucketDeletion(plan(bucket(false), ['delete']), true)).not.toThrow();
    expect(() => assertNoLockedBucketDeletion(plan(bucket(null), ['delete']), true)).not.toThrow();
    expect(() => assertNoLockedBucketDeletion(plan(bucket(true), ['update']), true)).not.toThrow();
    expect(() => assertNoLockedBucketDeletion({ resource_changes: [] }, true)).not.toThrow();
  });
});
