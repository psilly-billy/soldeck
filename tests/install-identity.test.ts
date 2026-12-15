import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  AnotherRunningCopyError, assertInstallMarkerAllows, readEnvironmentInstallMarker, refreshInstallMarker,
} from '../apps/worker/src/install-marker';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { collapseInstallLabelOnlyUpdates } from '../apps/worker/src/opentofu-plan-checks';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import {
  classifyResourceOwnership, environmentInstallMarkerKey, INSTALL_CONFLICT_CODE, installConflict,
  installConflictRefusal, InstallConflictError, isInstallConflictError, shortInstallId,
  type EnvironmentDestroyContext, type OpenTofuEnvironment, type PlannedResource,
} from '../packages/core/src';
import { FakeCloudAuditAdapter, FakeEnvironmentDestroyAdapter } from '../packages/core/src/fakes/audit-teardown';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src';
import {
  CLOUD_TARGET_AUDIT_QUEUE, cloudAuditsAndTeardown, ENVIRONMENT_TEARDOWN_QUEUE, ensureAuditTeardownQueues, runAuditTeardownWorker,
} from '../packages/db/src/audit-teardown';
import { classifySoldeckLabelled } from '../packages/db/src/external-resources';
import {
  allowInstallConflictInTransaction, assertEnvironmentNotInConflict, ensureInstallIdentity, environmentInstallConflict,
  getInstallIdentity, installIdentitySummary, recordInstallConflict, takeOverInstall, unconfirmedInstallConflict,
} from '../packages/db/src/install-identity';
import { ensureStructuralQueue, managedResources, runStructuralWorker, STRUCTURAL_CHANGE_QUEUE } from '../packages/db/src/managed-resources';
import { installInstanceScope } from '../packages/db/src/environment-records';
import { createHarness } from './harness';
import { approvalOf } from './change-approval';
import { withoutDefaultEnvironment } from './project-registration-fixtures';
import { WAIT_TIME_MS } from './wait-time';

type Harness = Awaited<ReturnType<typeof createHarness>>;
const org = DEFAULT_ORGANIZATION_ID;
const admin = { organizationId: org, actor: 'admin@example.test' };
const viewer = { organizationId: org, actor: 'viewer@example.test' };
const OTHER = '0b1d2c3e-4f50-4a6b-8c7d-9e0f1a2b3c4d';
const service = (name: string) => ({
  name, port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 1,
  ingress: 'private', computeDriver: 'cloud_run',
});

async function environmentIn(harness: Harness, cloudTargetId: string, name: string) {
  const store = applications(harness.pool, org);
  const app = await store.createApplication({ name: `App ${name} ${randomUUID().slice(0, 6)}` });
  return store.createEnvironment(app.id, { reviewChanges: false, name: 'dev', cloudTargetId, protectionTier: 'standard' }, new Set(['review_changes_off']));
}

async function newTarget(harness: Harness, suffix: string) {
  const projectId = `ii-${suffix}-${randomUUID().slice(0, 6)}`;
  const target = await harness.targets.register({ projectId, displayName: projectId, defaultRegion: 'us-central1' });
  // These tests add the environments themselves (an older Soldeck's project had none until opened).
  await withoutDefaultEnvironment(harness.pool, target.id);
  return target;
}

/** Puts one environment in conflict by trigger a, b or c. */
async function conflictBy(harness: Harness, kind: 'a' | 'b' | 'c', environmentId: string) {
  if (kind === 'a') {
    await harness.pool.query('UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = $3', [org, OTHER, environmentId]);
  } else if (kind === 'b') {
    expect(await recordInstallConflict(harness.pool, { organizationId: org, environmentId, kind: 'state_marker', otherInstallId: OTHER })).toBe(true);
  } else {
    const resource = {
      resourceType: 'service' as const, nativeName: `svc-${environmentId.slice(0, 8)}`, region: 'us-central1', status: 'Ready',
      metadata: { labels: { 'managed-by': 'soldeck', 'soldeck-org': org, 'soldeck-env': environmentId, 'soldeck-install': OTHER } },
    };
    const [classified] = await classifySoldeckLabelled(harness.pool, [resource]);
    expect(classified.metadata).toMatchObject({ soldeckInstall: 'other', soldeckInstallId: OTHER });
  }
}

const REFUSAL = installConflictRefusal(OTHER);

describe('classification', () => {
  const ours = '11111111-1111-4111-8111-111111111111';
  const earlier = '22222222-2222-4222-8222-222222222222';
  const known = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const unknown = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const context = { installId: ours, ownPreviousInstallIds: [earlier], knownEnvironmentIds: new Set([known]) };
  const base = { 'managed-by': 'soldeck', 'soldeck-org': org };
  test.each([
    ['our label, known env', { ...base, 'soldeck-env': known, 'soldeck-install': ours }, 'this_install', 'install_label_matches', false],
    ['earlier own id', { ...base, 'soldeck-env': known, 'soldeck-install': earlier }, 'this_install', 'install_label_matches', false],
    ['our label, unrecorded env', { ...base, 'soldeck-env': unknown, 'soldeck-install': ours }, 'this_install', 'install_label_matches_unrecorded_environment', false],
    ['other label, unknown env', { ...base, 'soldeck-env': unknown, 'soldeck-install': OTHER }, 'other_install', 'install_label_other', false],
    ['other label, known env (copied db)', { ...base, 'soldeck-env': known, 'soldeck-install': OTHER }, 'other_install', 'install_label_other_known_environment', true],
    ['install label wins over managed-by', { 'soldeck-install': ours.toUpperCase() }, 'this_install', 'install_label_matches', false],
    ['no install label, known env (backfill)', { ...base, 'soldeck-env': known }, 'this_install', 'known_environment', false],
    ['no install label, unknown env', { ...base, 'soldeck-env': unknown }, 'other_install', 'unknown_environment', false],
    ['managed-by only', base, 'other_install', 'unknown_environment', false],
    ['not Soldeck', { team: 'web' }, 'unknown', 'not_soldeck_managed', false],
    ['no labels', undefined, 'unknown', 'not_soldeck_managed', false],
  ] as const)('%s', (_name, labels, owner, reason, conflict) => {
    expect(classifyResourceOwnership(labels, context)).toMatchObject({ owner, reason, conflict });
  });

  test('refusal sentence and error', () => {
    // True for both ways such an environment gets here: a copied database and a rebuild from records.
    expect(REFUSAL).toBe(`This environment was made by another Soldeck install (install ${OTHER.slice(0, 8)}): ` +
      'it came from a copy of its database or was rebuilt from its records. ' +
      'Soldeck will not change or delete its resources from here, because the original install may still be running them.');
    const error = new InstallConflictError(installConflict('state_marker', OTHER));
    expect(error).toMatchObject({ code: INSTALL_CONFLICT_CODE, status: 409, message: REFUSAL });
    expect(isInstallConflictError(error)).toBe(true);
  });
});

describe('install marker (worker)', () => {
  const scope = { organizationId: org, environmentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', installId: '11111111-1111-4111-8111-111111111111' };
  const key = environmentInstallMarkerKey(scope);

  test('the marker sits next to default.tfstate, not as a .tfstate', () => {
    expect(key).toBe(`soldeck/${org}/${scope.environmentId}/install.json`);
  });

  test('missing marker is ours (backfill), written after apply, refreshed after the next', async () => {
    const store = new InMemoryStructuralArtifactStore();
    await expect(assertInstallMarkerAllows(store, scope)).resolves.toBeUndefined();
    expect(await refreshInstallMarker(store, scope, new Date('2026-01-01T00:00:00Z'))).toBe('written');
    const first = await readEnvironmentInstallMarker(store, scope);
    // The marker also carries the heartbeat time (`lastSeenAt`); this install's instance id only when one is given.
    expect(first.marker).toMatchObject({ installId: scope.installId, environmentId: scope.environmentId,
      writtenAt: '2026-01-01T00:00:00.000Z', lastAppliedAt: '2026-01-01T00:00:00.000Z' });
    expect(await refreshInstallMarker(store, scope, new Date('2026-02-01T00:00:00Z'))).toBe('refreshed');
    expect((await readEnvironmentInstallMarker(store, scope)).marker).toMatchObject({
      writtenAt: '2026-01-01T00:00:00.000Z', lastAppliedAt: '2026-02-01T00:00:00.000Z' });
  });

  test('a marker naming another install is never overwritten and refuses work', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const foreign = Buffer.from(JSON.stringify({ installId: OTHER, environmentId: scope.environmentId, writtenAt: 'x', lastAppliedAt: 'x' }));
    await store.putImmutable(key, foreign);
    expect(await refreshInstallMarker(store, scope)).toBe('other_install');
    expect((await store.get(key)).kind === 'ok' && (await readEnvironmentInstallMarker(store, scope)).marker?.installId).toBe(OTHER);
    await expect(assertInstallMarkerAllows(store, scope)).rejects.toMatchObject({ code: INSTALL_CONFLICT_CODE, message: REFUSAL });
    // A marker under an earlier own id (take-over) is ours.
    await expect(assertInstallMarkerAllows(store, { ...scope, ownPreviousInstallIds: [OTHER] })).resolves.toBeUndefined();
    // A run the user confirmed (copied_database, carried in the operation payload) proceeds.
    await expect(assertInstallMarkerAllows(store, scope, ['copied_database'])).resolves.toBeUndefined();
    await expect(assertInstallMarkerAllows(store, scope, ['state_bucket'])).rejects.toMatchObject({ code: INSTALL_CONFLICT_CODE });
  });

  test('an unreadable object at the key is never overwritten', async () => {
    const store = new InMemoryStructuralArtifactStore();
    await store.putImmutable(key, Buffer.from('not json'));
    expect(await refreshInstallMarker(store, scope)).toBe('unreadable');
    expect((await readEnvironmentInstallMarker(store, scope)).present).toBe(true);
  });

  test('the runner refuses to plan, apply or tear down while another running copy of this install holds the marker', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const ours = { instanceId: '22222222-2222-4222-8222-222222222222', replaceOthersBefore: new Date('2026-03-01T00:00:00Z') };
    const otherInstance = '33333333-3333-4333-8333-333333333333';
    // Same install id, another database, written after this database took over (the object's update time is now).
    await store.putImmutable(key, Buffer.from(JSON.stringify({ installId: scope.installId, instanceId: otherInstance,
      environmentId: scope.environmentId, writtenAt: '2026-03-02T00:00:00.000Z', lastAppliedAt: '2026-03-02T00:00:00.000Z',
      lastSeenAt: '2026-03-02T00:00:00.000Z' })));
    let executed = 0;
    const runner = new GcpOpenTofuStructuralAdapter({
      artifactStore: store, stateBucket: 'soldeck-state', workDirectory: '.', accessToken: async () => 'token',
      execute: async () => { executed += 1; return ''; }, reconcileRuntimeIam: async () => {},
    });
    const environment: OpenTofuEnvironment = {
      changeId: 'change-1', organizationId: org, environmentId: scope.environmentId, projectId: 'project-1', region: 'us-central1',
      protectionTier: 'standard', cloudTargetId: 'target-1', resourceId: 'resource-1', action: 'plan_apply',
      installId: scope.installId, ownPreviousInstallIds: [], instance: ours,
    };
    const resources = [{ id: 'resource-1', resourceType: 'service', spec: service('api') }] as unknown as PlannedResource[];
    await expect(runner.planEnvironment(environment, resources)).rejects.toBeInstanceOf(AnotherRunningCopyError);
    await expect(runner.planEnvironment(environment, resources)).rejects.toMatchObject({ code: 'another_running_copy' });
    const context: EnvironmentDestroyContext = {
      teardownId: 'teardown-1', organizationId: org, environmentId: scope.environmentId, environmentName: 'dev',
      cloudTargetId: 'target-1', projectId: 'project-1', region: 'us-central1', managedResources: [],
      installId: scope.installId, ownPreviousInstallIds: [], instance: ours,
    };
    await expect(runner.planEnvironmentDestroy(context)).rejects.toBeInstanceOf(AnotherRunningCopyError);
    await expect(runner.destroyEnvironment(context)).rejects.toBeInstanceOf(AnotherRunningCopyError);
    expect(executed).toBe(0);
    // Written before this database took over (or before the user said the other copy is stopped): replaceable.
    await expect(assertInstallMarkerAllows(store, { ...scope, instance: { ...ours, replaceOthersBefore: new Date(Date.now() + 60_000) } }))
      .resolves.toBeUndefined();
  });

  test('the runner refuses a teardown plan when the marker names another install, before running OpenTofu', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const context: EnvironmentDestroyContext = {
      teardownId: 'teardown-1', organizationId: org, environmentId: scope.environmentId, environmentName: 'dev',
      cloudTargetId: 'target-1', projectId: 'project-1', region: 'us-central1', managedResources: [],
      installId: scope.installId, ownPreviousInstallIds: [],
    };
    await store.putImmutable(key, Buffer.from(JSON.stringify({ installId: OTHER, environmentId: scope.environmentId })));
    let executed = 0;
    const runner = new GcpOpenTofuStructuralAdapter({
      artifactStore: store, stateBucket: 'soldeck-state', workDirectory: '.', accessToken: async () => 'token',
      execute: async () => { executed += 1; return ''; }, reconcileRuntimeIam: async () => {},
    });
    await expect(runner.planEnvironmentDestroy(context)).rejects.toMatchObject({ code: INSTALL_CONFLICT_CODE });
    await expect(runner.destroyEnvironment(context)).rejects.toMatchObject({ code: INSTALL_CONFLICT_CODE });
    expect(executed).toBe(0);
  });
});

describe('the missing label is not shown as a change', () => {
  test('label-only updates collapse into one quiet line', () => {
    const labels = { 'managed-by': 'soldeck', 'soldeck-env': 'e' };
    const view = {
      resource_changes: [
        { address: 'google_cloud_run_v2_service.services["s1"]', type: 'google_cloud_run_v2_service', name: 'services', index: 's1',
          mode: 'managed', change: { actions: ['update'], before: { labels, cpu: 1 }, after: { labels: { ...labels, 'soldeck-install': 'x' }, cpu: 1 } } },
        { address: 'google_storage_bucket.buckets["b1"]', type: 'google_storage_bucket', name: 'buckets', index: 'b1',
          mode: 'managed', change: { actions: ['update'], before: { labels, versioning: false }, after: { labels: { ...labels, 'soldeck-install': 'x' }, versioning: true } } },
      ],
    };
    const resources = [{ id: 's1', spec: { name: 'api' } }, { id: 'b1', spec: { name: 'assets' } }] as unknown as PlannedResource[];
    const output = ['~ Update Service api', '~ Update Bucket assets', 'Plan: 0 to add, 2 to change, 0 to destroy.'].join('\n');
    const collapsed = collapseInstallLabelOnlyUpdates(output, view as never, resources);
    expect(collapsed).not.toContain('~ Update Service api');
    expect(collapsed).toContain('~ Update Bucket assets');
    expect(collapsed).toContain('~ Add the soldeck-install label to 1 existing resource (no other change).');
  });
});

describe('install id at startup', () => {
  let harness: Harness;
  beforeAll(async () => { harness = await createHarness(); });
  afterAll(async () => { await harness?.close(); });

  test('stable across restarts and concurrent starts', async () => {
    const first = await getInstallIdentity(harness.pool);
    expect(first.installId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await ensureInstallIdentity(harness.pool)).installId).toBe(first.installId);
    const concurrent = await Promise.all(Array.from({ length: 5 }, () => ensureInstallIdentity(harness.pool)));
    expect(new Set(concurrent.map(identity => identity.installId))).toEqual(new Set([first.installId]));
    expect(concurrent.every(identity => identity.rotatedFrom === null)).toBe(true);
  });

  test('never rotates when the fingerprint is unknown', async () => {
    const before = await getInstallIdentity(harness.pool);
    const result = await ensureInstallIdentity(harness.pool, async () => null);
    expect(result).toMatchObject({ installId: before.installId, rotatedFrom: null });
  });

  test('rotates on a fingerprint change; old environments are refused; take-over restores them', async () => {
    const target = await newTarget(harness, 'rot');
    const old = await environmentIn(harness, target.id, 'before-copy');
    const before = await getInstallIdentity(harness.pool);
    expect(await environmentInstallConflict(harness.pool, org, old.id)).toBeNull();

    const rotated = await ensureInstallIdentity(harness.pool, async () => '999:1');
    expect(rotated.rotatedFrom).toBe(before.installId);
    expect(rotated.installId).not.toBe(before.installId);
    expect(rotated.previousInstallIds.at(-1)).toMatchObject({ installId: before.installId, reason: 'database_copied' });
    // A restart on the same (copied) database keeps the new id.
    expect((await ensureInstallIdentity(harness.pool, async () => '999:1')).installId).toBe(rotated.installId);

    expect(await environmentInstallConflict(harness.pool, org, old.id)).toMatchObject({ kind: 'copied_database', otherInstallId: before.installId });
    const fresh = await environmentIn(harness, target.id, 'after-copy');
    expect(await environmentInstallConflict(harness.pool, org, fresh.id)).toBeNull();
    const managed = managedResources(harness.pool, harness.boss, org);
    await expect(managed.upsertService(old.id, service('api'))).rejects.toMatchObject({
      status: 409, code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'copied_database' })] });

    const summary = await installIdentitySummary(harness.pool, org);
    expect(summary.installId).toBe(rotated.installId);
    expect(summary.conflicts.map(c => c.environmentId)).toContain(old.id);
    expect(summary.takeOverCandidates).toEqual([{ installId: before.installId, shortId: shortInstallId(before.installId), environmentCount: 1,
      environments: [expect.objectContaining({ environmentId: old.id, environmentName: 'dev', cloudTargetId: target.id })] }]);

    // No Soldeck role check: a former "viewer" reaches the typed-id check like anyone else.
    await expect(takeOverInstall(harness.pool, viewer, 'deadbeef')).rejects.toMatchObject({ code: 'install_take_over_refused' });
    await expect(takeOverInstall(harness.pool, admin, 'deadbeef')).rejects.toMatchObject({ code: 'install_take_over_refused' });
    const after = await takeOverInstall(harness.pool, admin, shortInstallId(before.installId).toUpperCase());
    expect(after.installId).toBe(before.installId);
    expect(after.conflicts).toEqual([]);
    expect(after.history.map(entry => entry.reason)).toEqual(['database_copied', 'take_over']);
    const identity = await getInstallIdentity(harness.pool);
    expect(identity.ownPreviousInstallIds).toEqual([rotated.installId]);
    // Both the restored and the environment made since are this install's.
    expect(await environmentInstallConflict(harness.pool, org, old.id)).toBeNull();
    expect(await environmentInstallConflict(harness.pool, org, fresh.id)).toBeNull();
    const { rows } = await harness.pool.query<{ action: string }>(
      `SELECT action FROM audit_log WHERE action IN ('install_id_rotated', 'install_take_over') ORDER BY id`);
    expect(rows.map(row => row.action)).toEqual(['install_id_rotated', 'install_take_over']);
    await expect(takeOverInstall(harness.pool, admin, shortInstallId(before.installId))).rejects.toMatchObject({ status: 409 });
  });
});

describe('refusals for environments in conflict', () => {
  let harness: Harness;
  let targetId: string;
  const tofu = new (class extends FakeOpenTofuExecutionAdapter {
    markerEnvironment: string | null = null;
    readonly environments = new Map<string, Readonly<OpenTofuEnvironment>>();
    override async planEnvironment(environment: Readonly<OpenTofuEnvironment>, resources: readonly PlannedResource[]) {
      this.environments.set(environment.environmentId, environment);
      if (environment.environmentId === this.markerEnvironment) {
        throw new InstallConflictError(installConflict('state_marker', OTHER));
      }
      return super.planEnvironment(environment, resources);
    }
  })();
  const destroy = new (class extends FakeEnvironmentDestroyAdapter {
    readonly planned = new Map<string, Readonly<EnvironmentDestroyContext>>();
    override async planEnvironmentDestroy(context: Readonly<EnvironmentDestroyContext>) {
      this.planned.set(context.environmentId, context);
      return super.planEnvironmentDestroy(context);
    }
  })();

  beforeAll(async () => {
    harness = await createHarness();
    await ensureStructuralQueue(harness.boss);
    await ensureAuditTeardownQueues(harness.boss);
    targetId = (await newTarget(harness, 'gate')).id;
  });
  afterAll(async () => { await harness?.close(); });

  const COPIED = new Set(['copied_database']);
  const asked = { status: 409, code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'copied_database' })] };
  const recorded = async (table: string, id: string) => (await harness.pool.query<{ confirmed_overrides: string[] }>(
    `SELECT confirmed_overrides FROM ${table} WHERE id = $1`, [id])).rows[0]?.confirmed_overrides;

  test.each(['a', 'b', 'c'] as const)('trigger %s: create, edit, delete and teardown ask first, and proceed once confirmed', async kind => {
    const [environment, teardownEnvironment, deleteEnvironment] = [
      await environmentIn(harness, targetId, `api-${kind}`),
      await environmentIn(harness, targetId, `api-${kind}-teardown`),
      await environmentIn(harness, targetId, `api-${kind}-delete`),
    ];
    const managed = managedResources(harness.pool, harness.boss, org);
    const teardowns = cloudAuditsAndTeardown(harness.pool, harness.boss, org);
    const store = applications(harness.pool, org);
    for (const id of [environment.id, teardownEnvironment.id, deleteEnvironment.id]) await conflictBy(harness, kind, id);
    // Without the confirmation: the copied-database question (never a hard install_conflict).
    await expect(managed.upsertService(environment.id, service('api'))).rejects.toMatchObject(asked);
    await expect(managed.removeService(environment.id, randomUUID())).rejects.toMatchObject(asked);
    await expect(teardowns.requestTeardown(environment.id, undefined, new Set(['permanent_delete']))).rejects.toMatchObject(asked);
    await expect(store.deleteEnvironment(environment.id, { confirmationText: 'dev' })).rejects.toMatchObject(asked);
    expect((await harness.pool.query('SELECT 1 FROM structural_changes WHERE environment_id = $1', [environment.id])).rowCount).toBe(0);
    // The guard trigger is the backstop behind every explicit check.
    await expect(harness.pool.query(`INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status)
      VALUES ($1, $2, $3, 'plan_apply', 'planning')`, [org, environment.id, randomUUID()])).rejects.toMatchObject({ code: 'SD409' });
    // The environment carries the conflict for the banner.
    const listed = (await store.listProjectEnvironments(targetId)).find(env => env.id === environment.id);
    expect(listed?.installConflict).toMatchObject({ otherInstallId: OTHER, reason: REFUSAL });

    // Confirmed: the work starts and its record remembers the accepted warning (for the worker).
    const { change } = await managed.upsertService(environment.id, service(`api-${kind}`), COPIED);
    expect(await recorded('structural_changes', change.id)).toEqual(['copied_database']);
    const teardown = await teardowns.requestTeardown(teardownEnvironment.id, undefined, new Set([...COPIED, 'permanent_delete']));
    expect(await recorded('environment_teardowns', teardown.id)).toEqual(['copied_database']);
    await store.deleteEnvironment(deleteEnvironment.id, { confirmationText: 'dev' }, COPIED);
    expect((await harness.pool.query('SELECT 1 FROM environments WHERE id = $1', [deleteEnvironment.id])).rowCount).toBe(0);
  });

  test('a normal environment is not asked', async () => {
    const environment = await environmentIn(harness, targetId, 'api-normal');
    const managed = managedResources(harness.pool, harness.boss, org);
    expect(await environmentInstallConflict(harness.pool, org, environment.id)).toBeNull();
    const { change } = await managed.upsertService(environment.id, service('ok'));
    expect(change.status).toBe('planning');
    expect(await recorded('structural_changes', change.id)).toEqual([]);
  });

  test('confirming an awaiting change asks first once the environment is in conflict, then records the answer', async () => {
    const environment = await environmentIn(harness, targetId, 'api-confirm');
    await harness.pool.query(`UPDATE environments SET protection_tier = 'protected' WHERE id = $1`, [environment.id]);
    const managed = managedResources(harness.pool, harness.boss, admin);
    const { change } = await managed.upsertService(environment.id, service('held'));
    await harness.pool.query(`UPDATE structural_changes SET status = 'awaiting_confirmation', plan_ref = 'p',
      confirmation_token = gen_random_uuid() WHERE id = $1`, [change.id]);
    await conflictBy(harness, 'a', environment.id);
    await expect(managed.confirmChange(change.id, await approvalOf(managed, change.id, 'dev'))).rejects.toMatchObject(asked);
    expect(await recorded('structural_changes', change.id)).toEqual([]);
    await managed.confirmChange(change.id, await approvalOf(managed, change.id, 'dev'), COPIED);
    expect(await recorded('structural_changes', change.id)).toEqual(['copied_database']);
  });

  test('confirming an awaiting teardown asks first once the environment is in conflict, then records the answer', async () => {
    await stopWorkers();
    const environment = await environmentIn(harness, targetId, 'api-teardown-confirm');
    const teardowns = cloudAuditsAndTeardown(harness.pool, harness.boss, org);
    const teardown = await teardowns.requestTeardown(environment.id, undefined, new Set(['permanent_delete']));
    await harness.pool.query(`UPDATE environment_teardowns SET status = 'awaiting_confirmation', plan_ref = gen_random_uuid(),
      plan_digest = 'digest', confirmation_token = gen_random_uuid() WHERE id = $1`, [teardown.id]);
    await conflictBy(harness, 'b', environment.id);
    await expect(teardowns.confirmTeardown(teardown.id, 'dev', 'digest')).rejects.toMatchObject(asked);
    expect(await recorded('environment_teardowns', teardown.id)).toEqual([]);
    await expect(teardowns.confirmTeardown(teardown.id, 'dev', 'digest', COPIED)).resolves.toMatchObject({ status: 'destroying' });
    expect(await recorded('environment_teardowns', teardown.id)).toEqual(['copied_database']);
  });

  test.each(['a', 'b', 'c'] as const)('trigger %s: the structural and teardown workers refuse admitted work nobody confirmed', async kind => {
    // Admitted while the environment was fine; the conflict appears before the worker runs.
    await stopWorkers();
    const changeEnvironment = await environmentIn(harness, targetId, `worker-change-${kind}`);
    const teardownEnvironment = await environmentIn(harness, targetId, `worker-teardown-${kind}`);
    const managed = managedResources(harness.pool, harness.boss, org);
    const { change } = await managed.upsertService(changeEnvironment.id, service(`w${kind}`));
    const teardown = await cloudAuditsAndTeardown(harness.pool, harness.boss, org).requestTeardown(teardownEnvironment.id, undefined, new Set(['permanent_delete']));
    await conflictBy(harness, kind, changeEnvironment.id);
    await conflictBy(harness, kind, teardownEnvironment.id);
    await startWorkers();
    await expect.poll(async () => (await harness.pool.query(
      'SELECT status, error_message FROM structural_changes WHERE id = $1', [change.id])).rows[0], { timeout: WAIT_TIME_MS, interval: 200 })
      .toEqual({ status: 'failed', error_message: REFUSAL });
    await expect.poll(async () => (await harness.pool.query(
      'SELECT status, error_message FROM environment_teardowns WHERE id = $1', [teardown.id])).rows[0], { timeout: WAIT_TIME_MS, interval: 200 })
      .toEqual({ status: 'recovery_required', error_message: REFUSAL });
    expect(tofu.plans).not.toContain(change.id);
  }, 40_000);

  test('the workers honour a confirmed copied-database warning and pass it to the OpenTofu runner', async () => {
    await stopWorkers();
    const changeEnvironment = await environmentIn(harness, targetId, 'worker-confirmed-change');
    const teardownEnvironment = await environmentIn(harness, targetId, 'worker-confirmed-teardown');
    await conflictBy(harness, 'a', changeEnvironment.id);
    await conflictBy(harness, 'a', teardownEnvironment.id);
    const managed = managedResources(harness.pool, harness.boss, org);
    const { change } = await managed.upsertService(changeEnvironment.id, service('confirmed'), COPIED);
    const teardown = await cloudAuditsAndTeardown(harness.pool, harness.boss, org)
      .requestTeardown(teardownEnvironment.id, undefined, new Set([...COPIED, 'permanent_delete']));
    await startWorkers();
    await expect.poll(async () => (await managed.getChange(change.id)).status, { timeout: WAIT_TIME_MS, interval: 200 }).toBe('succeeded');
    expect(tofu.environments.get(changeEnvironment.id)?.confirmedOverrides).toEqual(['copied_database']);
    await expect.poll(async () => (await harness.pool.query(
      'SELECT status FROM environment_teardowns WHERE id = $1', [teardown.id])).rows[0]?.status, { timeout: WAIT_TIME_MS, interval: 200 })
      .toBe('destroyed');
    expect(destroy.destroyCalls.find(call => call.environmentId === teardownEnvironment.id)?.confirmedOverrides).toEqual(['copied_database']);
    expect(destroy.planned.get(teardownEnvironment.id)?.confirmedOverrides).toEqual(['copied_database']);
    // The teardown worker hands the runner this database's instance too (another running copy is refused).
    expect(destroy.planned.get(teardownEnvironment.id)?.instance).toEqual(await installInstanceScope(harness.pool));
  });

  test('the runner\'s marker refusal is recorded, so the web app asks from then on', async () => {
    const environment = await environmentIn(harness, targetId, 'worker-marker');
    tofu.markerEnvironment = environment.id;
    const managed = managedResources(harness.pool, harness.boss, org);
    const { change } = await managed.upsertService(environment.id, service('marker'));
    await startWorkers();
    await expect.poll(async () => (await harness.pool.query(
      'SELECT status, error_message FROM structural_changes WHERE id = $1', [change.id])).rows[0], { timeout: WAIT_TIME_MS, interval: 200 })
      .toEqual({ status: 'failed', error_message: REFUSAL });
    expect(await environmentInstallConflict(harness.pool, org, environment.id)).toMatchObject({ kind: 'state_marker', otherInstallId: OTHER });
    await expect(managed.upsertService(environment.id, service('again'))).rejects.toMatchObject(asked);
  });

  test('the worker hands the runner this database\'s instance, so another running copy is refused', async () => {
    const environment = await environmentIn(harness, targetId, 'worker-instance');
    const managed = managedResources(harness.pool, harness.boss, org);
    const { change } = await managed.upsertService(environment.id, service('instance'));
    await startWorkers();
    await expect.poll(async () => (await managed.getChange(change.id)).status, { timeout: WAIT_TIME_MS, interval: 200 }).toBe('succeeded');
    const expected = await installInstanceScope(harness.pool);
    expect(expected.instanceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(tofu.environments.get(environment.id)?.instance).toEqual(expected);
  });

  test('the normal environment\'s change still completes', async () => {
    const environment = await environmentIn(harness, targetId, 'worker-normal');
    const managed = managedResources(harness.pool, harness.boss, org);
    const { change } = await managed.upsertService(environment.id, service('fine'));
    await startWorkers();
    await expect.poll(async () => (await managed.getChange(change.id)).status, { timeout: WAIT_TIME_MS, interval: 200 }).toBe('succeeded');
  });

  /** Workers run only between `startWorkers` and `stopWorkers`, so a test admits work before any worker can pick it up. */
  let started = false;
  async function startWorkers() {
    if (started) return;
    started = true;
    await runStructuralWorker(harness.pool, harness.boss, tofu);
    await runAuditTeardownWorker(harness.pool, harness.boss, new FakeCloudAuditAdapter(), destroy);
  }
  async function stopWorkers() {
    if (!started) return;
    for (const queue of [STRUCTURAL_CHANGE_QUEUE, ENVIRONMENT_TEARDOWN_QUEUE, CLOUD_TARGET_AUDIT_QUEUE]) {
      await harness.boss.offWork(queue, { wait: true });
    }
    started = false;
  }
});

describe('copied database: an overridable warning', () => {
  let harness: Harness;
  beforeAll(async () => { harness = await createHarness(); });
  afterAll(async () => { await harness?.close(); });

  const insertOperation = (db: { query: Harness['pool']['query'] }, targetId: string, environmentId: string) => db.query<{ confirmed_overrides: string[] }>(
    `INSERT INTO operations (organization_id, resource_id, resource_name, operation_type, ownership, cloud_target_id, environment_id, status, parameters)
     VALUES ($1, $2, 'job', 'job_run', 'managed', $3, $4, 'queued', '{}') RETURNING confirmed_overrides`, [org, randomUUID(), targetId, environmentId]);

  test('the gate asks first (409 confirmation_required) and proceeds when confirmed', async () => {
    const target = await newTarget(harness, 'warn');
    const environment = await environmentIn(harness, target.id, 'warn');
    await conflictBy(harness, 'a', environment.id);
    // Asks first, naming the other install and the permanent fix.
    await expect(assertEnvironmentNotInConflict(harness.pool, org, environment.id, new Set())).rejects.toMatchObject({
      status: 409, code: 'confirmation_required',
      warnings: [{ code: 'copied_database', message: expect.stringContaining('This install replaces the original') }],
      installConflict: expect.objectContaining({ kind: 'copied_database' }),
    });

    const client = await harness.pool.connect();
    try {
      await client.query('BEGIN');
      const accepted = await assertEnvironmentNotInConflict(client, org, environment.id, new Set(['copied_database']));
      expect(accepted).toEqual([expect.objectContaining({ code: 'copied_database' })]);
      // The guard trigger lets this transaction write for that environment, and stamps the row.
      const { rows: [row] } = await insertOperation(client, target.id, environment.id);
      expect(row.confirmed_overrides).toEqual(['copied_database']);
      await client.query('COMMIT');
    } finally { client.release(); }
    // The override ended with the transaction: the trigger refuses again.
    await expect(insertOperation(harness.pool, target.id, environment.id)).rejects.toMatchObject({ code: 'SD409' });
    // A clean environment needs nothing, and its rows carry no accepted warning.
    const clean = await environmentIn(harness, target.id, 'clean');
    await expect(assertEnvironmentNotInConflict(harness.pool, org, clean.id, new Set())).resolves.toEqual([]);
    expect((await insertOperation(harness.pool, target.id, clean.id)).rows[0].confirmed_overrides).toEqual([]);
  });

  test('the worker\'s re-check honours only a recorded confirmation', async () => {
    const target = await newTarget(harness, 'recheck');
    const environment = await environmentIn(harness, target.id, 'recheck');
    await conflictBy(harness, 'b', environment.id);
    expect(await unconfirmedInstallConflict(harness.pool, org, environment.id, [])).toMatchObject({ kind: 'state_marker' });
    expect(await unconfirmedInstallConflict(harness.pool, org, environment.id, null)).toMatchObject({ kind: 'state_marker' });
    expect(await unconfirmedInstallConflict(harness.pool, org, environment.id, ['copied_database'])).toBeNull();
  });

  test('migrations 050 and 051: the trigger honours the override only for the listed environments and records it', async () => {
    const target = await newTarget(harness, 'trigger');
    const [one, two] = [await environmentIn(harness, target.id, 'one'), await environmentIn(harness, target.id, 'two')];
    await conflictBy(harness, 'a', one.id);
    await conflictBy(harness, 'a', two.id);
    expect((await harness.pool.query('SELECT version FROM soldeck_migrations WHERE version IN (50, 51) ORDER BY version')).rows)
      .toEqual([{ version: 50 }, { version: 51 }]);
    const client = await harness.pool.connect();
    try {
      await client.query('BEGIN');
      await allowInstallConflictInTransaction(client, [one.id.toUpperCase()]);
      expect((await insertOperation(client, target.id, one.id)).rows[0].confirmed_overrides).toEqual(['copied_database']);
      await client.query('SAVEPOINT other');
      await expect(insertOperation(client, target.id, two.id)).rejects.toMatchObject({ code: 'SD409' });
      await client.query('ROLLBACK TO SAVEPOINT other');
      // A second confirmed gate in the same transaction adds to the list.
      await allowInstallConflictInTransaction(client, [two.id]);
      expect((await insertOperation(client, target.id, two.id)).rows[0].confirmed_overrides).toEqual(['copied_database']);
      await client.query('ROLLBACK');
    } finally { client.release(); }
  });
});

describe('pnpm doctor', () => {
  test('prints the install id and warns about copied environments and a pending rotation', async () => {
    const { installCheckResults } = await import('../scripts/soldeck/checks');
    const id = '11111111-1111-4111-8111-111111111111';
    expect(installCheckResults({ installId: id, storedFingerprint: '1:2', liveFingerprint: '1:2', conflicts: [] }))
      .toEqual([{ title: 'Install id', status: 'pass', detail: `${id} (copy detection on)` }]);
    expect(installCheckResults({ installId: id, storedFingerprint: null, liveFingerprint: null, conflicts: [] })[0].detail)
      .toContain('copy detection off');
    expect(installCheckResults({ installId: id, storedFingerprint: '1:2', liveFingerprint: '3:4', conflicts: [] })[0])
      .toMatchObject({ status: 'warn', detail: expect.stringContaining('next start takes a new install id') });
    const [, conflicts] = installCheckResults({ installId: id, storedFingerprint: '1:2', liveFingerprint: '1:2',
      conflicts: [{ environmentName: 'dev', projectId: 'p1', otherInstallId: OTHER }] });
    expect(conflicts).toMatchObject({ title: 'Copied environments', status: 'warn' });
    expect(conflicts.detail).toContain(`install ${OTHER.slice(0, 8)}`);
  });
});
