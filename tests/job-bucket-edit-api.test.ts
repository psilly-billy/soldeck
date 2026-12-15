/**
 * Editing a Managed Job or Bucket in place through the same plan/apply as a
 * Service (POST /api/environments/{id}/jobs|buckets with the same name). Covers auth, Managed-only
 * edits, Soldeck system bucket refusal, refusal while another change is active, server-enforced
 * risk confirmations, no-op edits, the plan
 * input the worker receives, and what the database holds after a failed apply.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMemoryGoogleSessionStore, setGoogleSessionDependencies } from '../apps/web/src/google-session';
import { managedExtrasRoute } from '../apps/web/src/managed-extras-api';
import { confirmStructuralChange } from '../apps/web/src/managed-resources-api';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import { type ManagedExtraType } from '../packages/core/src/managed-extras';
import { FakeSecretValueAdapter } from '../packages/core/src/fakes/managed-extras';
import {
  type OpenTofuEnvironment, type PlannedResource, type StructuralChange,
} from '../packages/core/src/managed-resources';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { applications } from '../packages/db/src/applications';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { managedExtras } from '../packages/db/src/managed-extras';
import { managedResources, runStructuralWorker } from '../packages/db/src/managed-resources';
import { createHarness } from './harness';
import { approvalBody } from './change-approval';

const organizationId = DEFAULT_ORGANIZATION_ID;

/** Records the resources each plan received and can fail the next apply. */
class RecordingTofu extends FakeOpenTofuExecutionAdapter {
  readonly planned = new Map<string, readonly PlannedResource[]>();
  failNextApply = false;

  override async planEnvironment(environment: OpenTofuEnvironment, resources: readonly PlannedResource[]) {
    this.planned.set(environment.changeId, structuredClone(resources));
    return super.planEnvironment(environment, resources);
  }

  override async applyEnvironment(environment: OpenTofuEnvironment, planRef: string) {
    if (this.failNextApply) {
      this.failNextApply = false;
      throw new Error('Simulated Cloud Storage failure.');
    }
    return super.applyEnvironment(environment, planRef);
  }
}

function request(body: unknown, method = 'POST') {
  return new Request('http://localhost', {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function context(id: string) {
  return { params: Promise.resolve({ id }) };
}

const jobInput = {
  name: 'report', command: [], args: [], cpuPreset: '1', memoryPreset: '512Mi', schedule: '0 2 * * *',
};
const bucketInput = { name: 'edit-media', storageClass: 'STANDARD', boundWorkloads: [] };

describe('Editing Managed Jobs and Buckets in place', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let cloudTargetId: string;
  const tofu = new RecordingTofu();
  const values = new FakeSecretValueAdapter();
  // The route resolves the signed-in actor; the store runs as that actor (role checks included).
  const route = (type: ManagedExtraType) => managedExtrasRoute(type, async actor => managedExtras(harness.pool, harness.boss, actor, values));
  const structural = async () => managedResources(harness.pool, harness.boss, organizationId);

  /** Each Environment gets its own GCP project, since resource names are unique per project. */
  async function environment(name: string, protectionTier = 'standard') {
    cloudTargetId = (await harness.targets.register({
      projectId: 'soldeck-edits-' + name, displayName: 'Edits ' + name, defaultRegion: 'us-central1',
    })).id;
    const app = applications(harness.pool, organizationId);
    const application = await app.createApplication({ name: 'App ' + name });
    return app.createEnvironment(application.id, { reviewChanges: false, name, protectionTier, cloudTargetId }, new Set(['review_changes_off']));
  }

  async function waitForChange(id: string, status: StructuralChange['status']) {
    await expect.poll(async () => (await (await structural()).getChange(id)).status, { timeout: 11000, interval: 100 }).toBe(status);
    return (await structural()).getChange(id);
  }

  async function post(type: ManagedExtraType, environmentId: string, body: unknown) {
    const response = await route(type).POST(request(body), context(environmentId));
    return { status: response.status, body: await response.json() as Record<string, unknown> & { change?: StructuralChange } };
  }

  async function changeCount(environmentId: string) {
    const { rows: [row] } = await harness.pool.query<{ count: string }>(
      'SELECT count(*) FROM structural_changes WHERE environment_id = $1', [environmentId]);
    return Number(row.count);
  }

  async function stored(environmentId: string, name: string) {
    const { rows: [row] } = await harness.pool.query<{ spec: Record<string, unknown>; applied: Record<string, unknown> | null; status: string }>(
      'SELECT spec, applied_spec AS applied, status FROM managed_resources WHERE environment_id = $1 AND name = $2', [environmentId, name]);
    return row;
  }

  /** Creates a resource and waits until it is applied. */
  async function provisioned(type: ManagedExtraType, environmentId: string, input: object) {
    const created = await post(type, environmentId, input);
    expect(created.status, JSON.stringify(created.body)).toBe(202);
    await waitForChange(created.body.change!.id, 'succeeded');
  }

  beforeAll(async () => {
    harness = await createHarness();
    await runStructuralWorker(harness.pool, harness.boss, tofu);
  }, 30_000);

  afterEach(() => {
    vi.unstubAllEnvs();
    setGoogleSessionDependencies(null);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await harness?.close();
  });

  it('requires a signed-in account: signed out is 401, and the signed-in account may edit', async () => {
    const env = await environment('auth');
    setGoogleSessionDependencies({ store: createMemoryGoogleSessionStore(null), accounts: new FakeAccountAccessAdapter() });
    expect((await post('job', env.id, jobInput)).status).toBe(401);
    expect(await changeCount(env.id)).toBe(0);
    setGoogleSessionDependencies(null);
    expect((await post('job', env.id, jobInput)).status).toBe(202);
    expect(await changeCount(env.id)).toBe(1);
  });

  it('edits every Job field through a plan, and the plan receives the edited spec', async () => {
    const env = await environment('job-edit');
    await provisioned('job', env.id, jobInput);
    const edited = {
      ...jobInput, cpuPreset: '2', memoryPreset: '4Gi', schedule: '30 3 * * 1',
      env: [{ name: 'MODE', value: 'full' }, { name: 'LEVEL', value: '2' }], maxRetries: 1, taskTimeoutSeconds: 900,
    };
    const response = await post('job', env.id, edited);
    expect(response.status).toBe(202);
    const change = await waitForChange(response.body.change!.id, 'succeeded');
    expect(change.diffSummary).toEqual({ toAdd: 0, toChange: 1, toDestroy: 0 });
    const planned = tofu.planned.get(change.id)!.find(resource => resource.resourceType === 'job');
    expect(planned?.spec).toEqual({ ...edited, computeDriver: 'cloud_run' });
    const row = await stored(env.id, 'report');
    expect(row).toMatchObject({ status: 'healthy', spec: planned!.spec, applied: planned!.spec });
  }, 30000);

  it('validates Job fields with the same limits as create', async () => {
    const env = await environment('job-limits');
    for (const bad of [
      { maxRetries: 11 }, { maxRetries: -1 }, { taskTimeoutSeconds: 0 }, { taskTimeoutSeconds: 86401 },
      { env: [{ name: 'PORT', value: '1' }] }, { env: [{ name: 'SOLDECK_X', value: '1' }] },
      { env: [{ name: '1BAD', value: '1' }] }, { env: [{ name: 'A', value: '1' }, { name: 'A', value: '2' }] },
      { env: [{ name: 'A', value: 'x'.repeat(32769) }] }, { schedule: 'every day' }, { cpuPreset: '1', memoryPreset: '4Gi' },
    ]) {
      expect((await post('job', env.id, { ...jobInput, ...bad })).status, JSON.stringify(bad).slice(0, 80)).toBe(400);
    }
    expect(await changeCount(env.id)).toBe(0);
  });

  it('refuses a plain variable that a bound Secret already injects', async () => {
    const env = await environment('job-secret-clash');
    await provisioned('secret', env.id, { name: 'db-password', boundWorkloads: ['report'] });
    const response = await post('job', env.id, { ...jobInput, env: [{ name: 'DB_PASSWORD', value: 'x' }] });
    expect(response.status).toBe(400);
    expect(response.body.error).toContain('bound Secret db-password');
  }, 20000);

  it('requires confirmation, enforced by the server, to remove a schedule', async () => {
    const env = await environment('job-schedule');
    await provisioned('job', env.id, jobInput);
    const { schedule: _schedule, ...unscheduled } = jobInput;
    const refused = await post('job', env.id, unscheduled);
    expect(refused).toMatchObject({ status: 400, body: { code: 'confirmation_required', risks: ['remove_schedule'] } });
    expect(await changeCount(env.id)).toBe(1);
    expect((await post('job', env.id, { ...unscheduled, confirmedRisks: ['nonsense'] })).status).toBe(400);
    const accepted = await post('job', env.id, { ...unscheduled, confirmedRisks: ['remove_schedule'] });
    expect(accepted.status).toBe(202);
    await waitForChange(accepted.body.change!.id, 'succeeded');
    expect((await stored(env.id, 'report')).spec).not.toHaveProperty('schedule');
    // Adding and changing a schedule needs no confirmation.
    expect((await post('job', env.id, { ...unscheduled, schedule: '0 4 * * *' })).status).toBe(202);
  }, 30000);

  it('does not create an operation for an edit that changes nothing', async () => {
    const env = await environment('noop');
    await provisioned('job', env.id, { ...jobInput, env: [{ name: 'A', value: '1' }] });
    await provisioned('bucket', env.id, bucketInput);
    const before = await changeCount(env.id);
    // Same values in a different key order, and a bucket form that sends its defaults explicitly.
    const { name, ...rest } = jobInput;
    const job = await post('job', env.id, { ...rest, name, env: [{ value: '1', name: 'A' }] });
    const bucket = await post('bucket', env.id, {
      ...bucketInput, labels: {}, versioning: false, publicAccessPrevention: 'enforced',
    });
    expect(job).toMatchObject({ status: 202, body: { unchanged: true, change: null } });
    expect(bucket).toMatchObject({ status: 202, body: { unchanged: true, change: null } });
    expect(await changeCount(env.id)).toBe(before);
  }, 30000);

  it('edits Bucket labels, versioning, lifecycle and public access prevention, with confirmations', async () => {
    const env = await environment('bucket-edit');
    // Bucket names are global, so this test uses its own.
    const bucketInput = { name: 'edit-settings', storageClass: 'STANDARD', boundWorkloads: [] };
    await provisioned('bucket', env.id, bucketInput);

    // Labels and turning versioning on are safe.
    const safe = await post('bucket', env.id, { ...bucketInput, labels: { team: 'web' }, versioning: true });
    expect(safe.status).toBe(202);
    const safeChange = await waitForChange(safe.body.change!.id, 'succeeded');
    expect(tofu.planned.get(safeChange.id)!.find(resource => resource.resourceType === 'bucket')?.spec)
      .toEqual({ ...bucketInput, labels: { team: 'web' }, versioning: true });

    // A new delete rule and a noncurrent-versions rule each need confirmation.
    const lifecycle = { ...bucketInput, labels: { team: 'web' }, versioning: true, lifecycle: { deleteAfterDays: 30, noncurrentVersionsToKeep: 3 } };
    expect(await post('bucket', env.id, lifecycle)).toMatchObject({
      status: 400, body: { code: 'confirmation_required', risks: ['lifecycle_deletes_objects', 'lifecycle_deletes_noncurrent_versions'] },
    });
    expect((await post('bucket', env.id, { ...lifecycle, confirmedRisks: ['lifecycle_deletes_objects'] })).body)
      .toMatchObject({ risks: ['lifecycle_deletes_noncurrent_versions'] });
    const withRules = await post('bucket', env.id, {
      ...lifecycle, confirmedRisks: ['lifecycle_deletes_objects', 'lifecycle_deletes_noncurrent_versions'],
    });
    expect(withRules.status).toBe(202);
    await waitForChange(withRules.body.change!.id, 'succeeded');

    // Loosening a rule is safe; tightening it again needs confirmation.
    const looser = { ...lifecycle, lifecycle: { deleteAfterDays: 60, noncurrentVersionsToKeep: 3 } };
    const loosened = await post('bucket', env.id, looser);
    expect(loosened.status).toBe(202);
    await waitForChange(loosened.body.change!.id, 'succeeded');
    expect(await post('bucket', env.id, lifecycle)).toMatchObject({ status: 400, body: { risks: ['lifecycle_deletes_objects'] } });

    // Turning versioning off (and with it the noncurrent rule) needs confirmation.
    const unversioned = { ...looser, versioning: false, lifecycle: { deleteAfterDays: 60 } };
    expect(await post('bucket', env.id, unversioned)).toMatchObject({ status: 400, body: { risks: ['disable_versioning'] } });
    const off = await post('bucket', env.id, { ...unversioned, confirmedRisks: ['disable_versioning'] });
    expect(off.status).toBe(202);
    await waitForChange(off.body.change!.id, 'succeeded');
    // Stored as false (not left out), so OpenTofu turns versioning off rather than leaving it alone.
    expect((await stored(env.id, 'edit-settings')).spec).toMatchObject({ versioning: false });

    // Public access prevention: any signed-in account may turn it off once it confirms the risk.
    const inherited = { ...unversioned, publicAccessPrevention: 'inherited' };
    const confirmed = { ...inherited, confirmedRisks: ['disable_public_access_prevention'] };
    expect(await post('bucket', env.id, inherited)).toMatchObject({
      status: 400, body: { risks: ['disable_public_access_prevention'] },
    });
    const opened = await post('bucket', env.id, confirmed);
    expect(opened.status).toBe(202);
    await waitForChange(opened.body.change!.id, 'succeeded');
    // Keeping it Inherited on a later edit, or turning it back on, needs nothing.
    expect((await post('bucket', env.id, { ...inherited, labels: { team: 'api' } })).status).toBe(202);
  }, 60000);

  it('refuses reserved labels and invalid Bucket fields', async () => {
    const env = await environment('bucket-limits');
    for (const bad of [
      { labels: { 'soldeck-system': 'true' } }, { labels: { 'goog-managed': 'x' } }, { labels: { 'managed-by': 'me' } },
      { labels: { Team: 'web' } }, { labels: { team: 'Web' } }, { labels: ['team'] },
      { labels: Object.fromEntries(Array.from({ length: 33 }, (_, index) => ['l' + index, 'v'])) },
      { versioning: 'yes' }, { publicAccessPrevention: 'off' },
      { lifecycle: { deleteAfterDays: 0 } }, { lifecycle: { deleteAfterDays: 3651 } }, { lifecycle: { ageDays: 3 } },
      { lifecycle: { noncurrentVersionsToKeep: 2 } },
    ]) {
      expect((await post('bucket', env.id, { ...bucketInput, ...bad })).status, JSON.stringify(bad).slice(0, 80)).toBe(400);
    }
    expect(await changeCount(env.id)).toBe(0);
  });

  it('asks before editing a bucket that holds Soldeck records, and records the accepted warning', async () => {
    const env = await environment('system-bucket');
    await provisioned('bucket', env.id, { ...bucketInput, name: 'edit-later-system' });
    vi.stubEnv('SOLDECK_STATE_BUCKET', 'edit-later-system');
    const edit = { ...bucketInput, name: 'edit-later-system', labels: { team: 'web' } };
    const before = await changeCount(env.id);
    const response = await post('bucket', env.id, edit);
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'state_bucket' })] });
    expect(await changeCount(env.id)).toBe(before);
    const accepted = await post('bucket', env.id, { ...edit, confirmOverrides: ['state_bucket'] });
    expect(accepted.status).toBe(202);
    const { rows: [audit] } = await harness.pool.query(
      "SELECT details FROM audit_log WHERE details->>'changeId' = $1 AND action = 'structural_plan_requested'", [accepted.body.change!.id]);
    expect(audit.details).toMatchObject({ acceptedOverrides: ['state_bucket'] });
  }, 20000);

  it('only edits Managed resources: a name that exists only in GCP (External) is refused', async () => {
    const env = await environment('external');
    await harness.pool.query(`INSERT INTO external_resources
      (organization_id, cloud_target_id, resource_type, native_name, region, status, metadata, last_synced_at)
      VALUES ($1, $2, 'job', 'existing-job', 'us-central1', 'ready', '{}', now())`, [organizationId, cloudTargetId]);
    const response = await post('job', env.id, { ...jobInput, name: 'existing-job', env: [{ name: 'A', value: '1' }] });
    expect(response.status).toBe(400);
    expect(response.body.error).toContain('already in use');
  });

  it('refuses an edit while another change is active on the Environment, the same as for a Service', async () => {
    const env = await environment('busy', 'protected');
    const created = await post('job', env.id, jobInput);
    await waitForChange(created.body.change!.id, 'awaiting_confirmation');
    const busy = await post('job', env.id, { ...jobInput, maxRetries: 2 });
    expect(busy.status).toBe(409);
    expect(busy.body.error).toContain('active structural change');
    expect((await confirmStructuralChange(created.body.change!.id, request(await approvalBody(harness.pool, created.body.change!.id, env.name)),
      structural)).status).toBe(202);
    await waitForChange(created.body.change!.id, 'succeeded');
    // In a Protected Environment the edit waits for the typed approval, like any structural change.
    const edit = await post('job', env.id, { ...jobInput, maxRetries: 2 });
    expect(edit.status).toBe(202);
    await waitForChange(edit.body.change!.id, 'awaiting_confirmation');
  }, 30000);

  it('keeps the applied configuration when an apply fails, and lets the same edit be retried', async () => {
    const env = await environment('failed-apply');
    const bucketInput = { name: 'edit-retry', storageClass: 'STANDARD', boundWorkloads: [] };
    await provisioned('bucket', env.id, bucketInput);
    tofu.failNextApply = true;
    const edit = { ...bucketInput, labels: { team: 'web' } };
    const failed = await post('bucket', env.id, edit);
    await waitForChange(failed.body.change!.id, 'failed');
    const row = await stored(env.id, 'edit-retry');
    // The desired spec records the request (as for a Service); the applied spec, which plans of other
    // resources use, still holds what GCP has, and the resource is marked failed.
    expect(row).toMatchObject({ status: 'failed', spec: edit, applied: bucketInput });
    const retry = await post('bucket', env.id, edit);
    expect(retry.status).toBe(202);
    expect(retry.body).not.toHaveProperty('unchanged');
    await waitForChange(retry.body.change!.id, 'succeeded');
    expect(await stored(env.id, 'edit-retry')).toMatchObject({ status: 'healthy', spec: edit, applied: edit });
  }, 30000);
});
