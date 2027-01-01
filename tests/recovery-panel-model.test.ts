import type { StructuralChange } from '../packages/core/src/index';
import { describe, expect, it } from 'vitest';
import { liveItemFromChange, readablePlan } from '../apps/web/src/components/workspace/model';
import { cleanRecoveryError, recoverySummary } from '../apps/web/src/components/workspace/recovery-summary';

const STOPPED_DB_ERROR = 'OpenTofu apply outcome is unknown. Recovery is required. OpenTofu apply failed: Error: Error, failed to update instance settings for : googleapi: Error 400: Invalid request: Instance properties other than activation policy and deletion_protection_enabled are not allowed to be updated when the instance is stopped and not started in the same operation.., invalid with google_sql_database_instance.databases["a8e0b07a-f3cb-47f2-895d-4f67edbefb4b"], on main.tf line 404, in resource "google_sql_database_instance" "databases": 404: resource "google_sql_database_instance" "databases" { OpenTofu backend exclusivity or a zero-change verification plan could not be established.';
const BUSY_JOB_ERROR = 'OpenTofu apply outcome is unknown. Recovery is required. OpenTofu apply failed: Error: Error when reading or editing Job: googleapi: Error 409: sync mutate calls cannot be queued Details: [ { "@type": "type.googleapis.com/google.rpc.ResourceInfo", "resourceName": "projects/p/locations/europe-west1/jobs/soldeck-d8d0-r12-job" } ] OpenTofu backend exclusivity or a zero-change verification plan could not be established.';

const ENGINE_WORDS = /OpenTofu|backend|plan_ref|google_[a-z_]+\.|zero-change|exclusivity|reconcil|[0-9a-f]{8}-[0-9a-f]{4}/i;

const names: Record<string, { name: string; kind: 'bucket' | 'database' | 'job' }> = {
  'bucket-1': { name: 'media', kind: 'bucket' },
  'a8e0b07a-f3cb-47f2-895d-4f67edbefb4b': { name: 'test-db', kind: 'database' },
  'job-1': { name: 'r12-job', kind: 'job' },
};
const lookup = (id: string) => names[id];

const change = (overrides: Partial<StructuralChange>): StructuralChange => ({
  id: 'chg-1', organizationId: 'org', environmentId: 'env', resourceId: 'bucket-1',
  action: 'plan_apply', status: 'recovery_required',
  diffSummary: { toAdd: 1, toChange: 4, toDestroy: 0 },
  planOutput: '+ Create Bucket media\n~ Update Private service range 0\n~ Add the soldeck-install label to 3 existing resources (no other change).\nPlan: 1 to add, 4 to change, 0 to destroy.',
  confirmedAt: null, errorMessage: STOPPED_DB_ERROR, createdAt: '2026-12-05T10:00:00Z', completedAt: null,
  ...overrides,
});
const env = { name: 'default', protectionTier: 'standard' as const };

describe('recovery panel model', () => {
  it('titles a create as Create, from the plan line for the resource, even when other resources are updated', () => {
    const item = liveItemFromChange(change({}), lookup, env);
    // The preview touches two resources, so the heading says so.
    expect(item.title).toBe('Create Bucket media and update 1 other resource');
    expect(liveItemFromChange(change({ status: 'applying' }), lookup, env).title).toBe('Create Bucket media and update 1 other resource');
    expect(liveItemFromChange(change({ planOutput: '~ Update Bucket media\nPlan: 0 to add, 1 to change, 0 to destroy.', diffSummary: { toAdd: 0, toChange: 1, toDestroy: 0 } }), lookup, env).title)
      .toBe('Update Bucket media');
    // Without a matching plan line, the diff counts decide.
    expect(liveItemFromChange(change({ planOutput: null }), lookup, env).title).toBe('Update Bucket media');
  });

  it('marks the stopped step as failed, never as still in progress', () => {
    const item = liveItemFromChange(change({}), lookup, env);
    expect(item.steps.map(step => [step.key, step.state])).toEqual([
      ['queued', 'done'], ['planning', 'done'], ['applying', 'failed'], ['done', 'upcoming'],
    ]);
    expect(item.steps.some(step => step.state === 'current')).toBe(false);
    expect(item.statusLabel).toBe('Needs your decision');
  });

  it('leads with one plain sentence naming the refused resource by name', () => {
    const item = liveItemFromChange(change({}), lookup, env);
    expect(item.recovery?.headline).toBe(
      'Google Cloud refused to change the Database test-db because it is stopped. This happened while creating the Bucket media.',
    );
    expect(item.recovery?.changed).toMatch(/could not confirm which parts of this change were made/);
    expect(item.recovery?.headline).not.toMatch(ENGINE_WORDS);
    expect(item.recovery?.changed).not.toMatch(ENGINE_WORDS);
  });

  it('keeps the provider error for "Show full error" without the engine framing', () => {
    const item = liveItemFromChange(change({}), lookup, env);
    expect(item.recovery?.fullError).toMatch(/^Error: Error, failed to update instance settings/);
    expect(item.recovery?.fullError).toMatch(/googleapi: Error 400/);
    expect(item.recovery?.fullError).not.toMatch(/OpenTofu|exclusivity|Recovery is required/);
    expect(item.errorMessage).toBe(item.recovery?.fullError);
  });

  it('explains a busy resource and falls back to the change subject when no address is named', () => {
    const summary = recoverySummary({
      errorMessage: BUSY_JOB_ERROR, subject: 'the Job r12-job', verbing: 'removing', lookup: () => undefined,
    });
    expect(summary.headline).toBe('Google Cloud refused to change the Job r12-job because Google Cloud was still busy with another change to it.');
    expect(summary.headline).not.toMatch(ENGINE_WORDS);
  });

  it('says a bucket name is taken, not that Google Cloud is busy, though both are answered 409', () => {
    const taken = recoverySummary({
      errorMessage: 'OpenTofu apply failed: Error: googleapi: Error 409: The requested bucket name is not available. The bucket namespace is shared by all users of the system. Please select a different name and try again., conflict',
      subject: 'the Bucket media', verbing: 'creating', lookup: () => undefined,
    });
    expect(taken.headline).toBe('Google Cloud refused to change the Bucket media because that name is already used by a bucket somewhere else in Google Cloud, where bucket names are shared by everyone.');
    const exists = recoverySummary({
      errorMessage: 'OpenTofu apply failed: Error: googleapi: Error 409: Resource already exists, alreadyExists',
      subject: 'the Secret token', verbing: 'creating', lookup: () => undefined,
    });
    expect(exists.headline).toBe('Google Cloud refused to change the Secret token because something with that name already exists.');
  });

  it('blames the signed-in Google account for a missing permission, never Soldeck', () => {
    const summary = recoverySummary({
      errorMessage: "googleapi: Error 403: Permission 'run.services.update' denied on resource 'projects/p/locations/r/services/web', forbidden",
      subject: 'the Service web', verbing: 'updating', lookup: () => undefined,
    });
    expect(summary.headline).toBe('Google Cloud refused to change the Service web because your Google account does not have permission.');
    expect(summary.headline).not.toMatch(/Soldeck does not have/);
  });

  it('names billing turned off ahead of permission on a 403 billing error', () => {
    const summary = recoverySummary({
      errorMessage: 'googleapi: Error 403: The billing account for the owning project is disabled in state closed',
      subject: 'the Service web', verbing: 'creating', lookup: () => undefined,
    });
    expect(summary.headline).toBe('Google Cloud refused to change the Service web because billing is turned off or not linked for this project.');
  });

  it('never shows a raw id for an unknown resource and has a plain sentence without a provider error', () => {
    const unknown = recoverySummary({
      errorMessage: 'googleapi: Error 400: bad, invalid with google_storage_bucket.buckets["11111111-2222-3333-4444-555555555555"]',
      subject: 'the Bucket media', verbing: 'updating', lookup: () => undefined,
    });
    expect(unknown.headline).toBe('Google Cloud refused to change a Bucket. This happened while updating the Bucket media.');
    const interrupted = recoverySummary({
      errorMessage: 'Structural apply job terminated without a verified completion receipt; environment remains locked for inspected recovery.',
      subject: 'the Secret api-key', verbing: 'creating', lookup: () => undefined,
    });
    expect(interrupted.headline).toBe('Soldeck stopped part-way through creating the Secret api-key.');
    expect(cleanRecoveryError('OpenTofu apply outcome is unknown. Recovery is required.')).toBeNull();
  });

  it('makes plan lines readable: ids become names, nameless infrastructure loses its index', () => {
    expect(readablePlan('- Delete Database a8e0b07a-f3cb-47f2-895d-4f67edbefb4b\n~ Update Private service range 0\n+ Create Secret 0', lookup))
      .toBe('- Delete Database test-db\n~ Update Private service range\n+ Create Secret 0');
    expect(liveItemFromChange(change({}), lookup, env).detail).toContain('~ Update Private service range\n');
  });
});
