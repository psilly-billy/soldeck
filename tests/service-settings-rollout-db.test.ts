// The structural worker's part of a settings change that rolls out: it tells the runner which services
// have automatic promotion paused, records in Activity where each service's traffic went, and ends a
// change whose new revision did not become ready as failed, with its settings applied and the reason.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ServiceRolloutIncompleteError, StructuralApplyOutcomeUnknownError, type OpenTofuEnvironment, type OpenTofuPlan,
  type PlannedResource, type ServiceRolloutResult,
} from '../packages/core/src/managed-resources';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { applications } from '../packages/db/src/applications';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { ensureStructuralQueue, managedResources, runStructuralWorker } from '../packages/db/src/managed-resources';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const serviceSpec = {
  name: 'checkout', port: 8080, cpuPreset: '1', memoryPreset: '512Mi',
  minInstances: 0, maxInstances: 3, ingress: 'private', computeDriver: 'cloud_run',
} as const;

/** The fake cloud: what each plan and apply was told, and what the next apply reports for traffic. */
class RolloutTofu extends FakeOpenTofuExecutionAdapter {
  readonly paused = new Map<string, string[] | undefined>();
  next: { results: ServiceRolloutResult[]; fail?: boolean } | null = null;
  /** The next apply stops with its outcome unknown (the worker stopped mid-rollout). */
  interruptNext = false;

  override async planEnvironment(environment: OpenTofuEnvironment, resources: readonly PlannedResource[]): Promise<OpenTofuPlan> {
    this.paused.set(`plan:${environment.changeId}`, environment.pausedServices);
    return super.planEnvironment(environment, resources);
  }

  override async applyEnvironment(environment: OpenTofuEnvironment, planRef: string) {
    this.paused.set(`apply:${environment.changeId}`, environment.pausedServices);
    if (this.interruptNext) {
      this.interruptNext = false;
      throw new StructuralApplyOutcomeUnknownError('Interrupted rollout.', planRef, 'interrupted');
    }
    const applied = await super.applyEnvironment(environment, planRef);
    const next = this.next;
    this.next = null;
    if (next?.fail) throw new ServiceRolloutIncompleteError(`The change was applied in Google Cloud, but its new settings do not serve traffic yet. ${next.results[0].sentence}`, next.results);
    return { ...applied, ...(next ? { serviceRollouts: next.results } : {}) };
  }
}

describe('a settings change that rolls out, in the structural worker', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const tofu = new RolloutTofu();
  const actor = { actor: 'person@example.test', organizationId: DEFAULT_ORGANIZATION_ID } as const;
  const service = () => managedResources(harness.pool, harness.boss, actor);

  async function environment(name: string) {
    const target = await harness.targets.register({ projectId: `rollout-${name}`, displayName: name, defaultRegion: 'us-central1' });
    const created = await applications(harness.pool, DEFAULT_ORGANIZATION_ID).createProjectEnvironment(target.id, { reviewChanges: false, name, protectionTier: 'standard' }, new Set(['review_changes_off']));
    return { ...created, projectId: target.projectId };
  }

  async function settled(changeId: string) {
    await expect.poll(async () => ['planning', 'applying'].includes((await service().getChange(changeId)).status) ? 'busy' : 'settled',
      { timeout: WAIT_TIME_MS, interval: 100 }).toBe('settled');
    return service().getChange(changeId);
  }

  async function trafficEntries(changeId: string) {
    const { rows } = await harness.pool.query<{ outcome: string; details: Record<string, unknown> }>(
      `SELECT outcome, details FROM audit_log WHERE details->>'changeId' = $1 AND action = 'structural_service_traffic' ORDER BY id`, [changeId]);
    return rows;
  }

  beforeAll(async () => {
    harness = await createHarness();
    await ensureStructuralQueue(harness.boss);
    await runStructuralWorker(harness.pool, harness.boss, tofu);
  });
  afterAll(async () => { await harness?.close(); });

  it('records in Activity where the traffic went, and passes which services have automatic promotion paused', async () => {
    const env = await environment('moved');
    const first = await service().upsertService(env.id, serviceSpec);
    expect((await settled(first.change.id)).status).toBe('succeeded');
    await harness.pool.query(`INSERT INTO service_traffic_controls (organization_id, project_id, region, native_name, auto_promote_paused)
      VALUES ($1, $2, 'us-central1', 'other-service', true)`, [DEFAULT_ORGANIZATION_ID, env.projectId]);

    tofu.next = { results: [{
      service: 'checkout', revision: 'checkout-00002', outcome: 'moved', percent: 100, from: ['checkout-00001'],
      sentence: 'Service checkout: Soldeck sent the new revision checkout-00002 the 100% that checkout-00001 served.',
    }] };
    const { change } = await service().upsertService(env.id, { ...serviceSpec, memoryPreset: '1Gi' });
    expect((await settled(change.id)).status).toBe('succeeded');
    expect(tofu.paused.get(`plan:${change.id}`)).toEqual(['other-service']);
    expect(tofu.paused.get(`apply:${change.id}`)).toEqual(['other-service']);
    const entries = await trafficEntries(change.id);
    expect(entries).toEqual([{ outcome: 'moved', details: expect.objectContaining({
      serviceName: 'checkout', revision: 'checkout-00002', percent: 100, from: ['checkout-00001'],
      summary: 'Service checkout: Soldeck sent the new revision checkout-00002 the 100% that checkout-00001 served.',
    }) }]);
  });

  it('ends a change whose new revision did not become ready as failed, with its settings applied and where traffic stays', async () => {
    const env = await environment('notready');
    const first = await service().upsertService(env.id, serviceSpec);
    expect((await settled(first.change.id)).status).toBe('succeeded');
    const sentence = 'Service checkout: the new revision checkout-00002 has the new settings but did not become ready. '
      + 'Traffic stays on checkout-00001 (100%), which keeps the earlier settings. Correct the settings and apply again, or deploy again.';
    tofu.next = { fail: true, results: [{ service: 'checkout', revision: 'checkout-00002', outcome: 'not_ready', sentence }] };
    const { change } = await service().upsertService(env.id, { ...serviceSpec, memoryPreset: '1Gi' });
    const failed = await settled(change.id);
    expect(failed.status).toBe('failed');
    expect(failed.errorMessage).toContain(sentence);
    // Not retried: applied once.
    expect(tofu.applies.filter(id => id === change.id)).toHaveLength(1);
    // The settings were applied, so the next change starts from them.
    const { rows: [row] } = await harness.pool.query<{ applied: { memoryPreset: string } }>(
      `SELECT applied_spec AS applied FROM managed_resources WHERE id = $1`, [change.resourceId]);
    expect(row.applied.memoryPreset).toBe('1Gi');
    expect(await trafficEntries(change.id)).toEqual([{ outcome: 'not_ready', details: expect.objectContaining({ summary: sentence }) }]);
  });
  async function interrupted(name: string) {
    const env = await environment(name);
    const first = await service().upsertService(env.id, serviceSpec);
    expect((await settled(first.change.id)).status).toBe('succeeded');
    tofu.interruptNext = true;
    const { change } = await service().upsertService(env.id, { ...serviceSpec, memoryPreset: '1Gi' });
    await expect.poll(async () => (await service().getChange(change.id)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('recovery_required');
    const { rows: [row] } = await harness.pool.query<{ plan_ref: string }>('SELECT plan_ref FROM structural_changes WHERE id = $1', [change.id]);
    return { change, planRef: row.plan_ref };
  }

  it('recovery that finishes an interrupted rollout whose new revision is not ready ends the change failed, settings applied, traffic recorded', async () => {
    const { change, planRef } = await interrupted('recover-notready');
    const sentence = 'Service checkout: the new revision checkout-00002 has the new settings but did not become ready. '
      + 'Traffic stays on checkout-00001 (100%), which keeps the earlier settings. Correct the settings and apply again, or deploy again.';
    tofu.setRecoveryOutcome(planRef, new ServiceRolloutIncompleteError(`The change was applied in Google Cloud, but its new settings do not serve traffic yet. ${sentence}`,
      [{ service: 'checkout', revision: 'checkout-00002', outcome: 'not_ready', sentence }]));
    await service().reconcileChange(change.id, { action: 'reverify_and_resume' });
    await expect.poll(async () => (await service().getChange(change.id)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('failed');
    const failed = await service().getChange(change.id);
    expect(failed.errorMessage).toContain(sentence);
    const { rows: [row] } = await harness.pool.query<{ applied: { memoryPreset: string }; reason: string | null }>(
      `SELECT m.applied_spec AS applied, c.recovery_reason AS reason FROM managed_resources m JOIN structural_changes c ON c.resource_id = m.id
       WHERE c.id = $1`, [change.id]);
    expect(row.applied.memoryPreset).toBe('1Gi');
    expect(row.reason).toBeNull();
    expect(await trafficEntries(change.id)).toEqual([{ outcome: 'not_ready', details: expect.objectContaining({ summary: sentence }) }]);
  });

  it('recovery that finishes an interrupted rollout records where the traffic went', async () => {
    const { change, planRef } = await interrupted('recover-moved');
    const sentence = 'Service checkout: Soldeck sent the new revision checkout-00002 the 100% that checkout-00001 served.';
    tofu.setRecoveryOutcome(planRef, { outcome: 'resumed', nativeName: 'checkout', state: { lineage: 'l', serial: 2, generation: '1' },
      serviceRollouts: [{ service: 'checkout', revision: 'checkout-00002', outcome: 'moved', percent: 100, from: ['checkout-00001'], sentence }] });
    await service().reconcileChange(change.id, { action: 'reverify_and_resume' });
    await expect.poll(async () => (await service().getChange(change.id)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('succeeded');
    expect(await trafficEntries(change.id)).toEqual([{ outcome: 'moved', details: expect.objectContaining({ summary: sentence, percent: 100 }) }]);
  });
});

describe('the real rollout code in the structural worker, with only the cloud faked', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let root = '';
  const actor = { actor: 'person@example.test', organizationId: DEFAULT_ORGANIZATION_ID } as const;
  const service = () => managedResources(harness.pool, harness.boss, actor);
  const REVISION = 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION';
  const IMAGE = 'europe-docker.pkg.dev/example-project/app/checkout@sha256:' + 'c'.repeat(64);
  const path = (revision: string) => `projects/example-project/locations/us-central1/services/checkout/revisions/${revision}`;
  // One Cloud Run service, checkout, serving checkout-00001 with a pinned 100%.
  const cloud = {
    service: {
      etag: 'etag-1', reconciling: false, latestReadyRevision: path('checkout-00001'), latestCreatedRevision: path('checkout-00001'),
      template: { containers: [{ image: IMAGE }] },
      traffic: [{ type: REVISION, revision: 'checkout-00001', percent: 100 }] as { type: string; revision: string; percent: number }[],
    } as Record<string, unknown> & { traffic: { type: string; revision: string; percent: number }[] },
    ready: new Set(['checkout-00001']),
    changes: [] as unknown[],
  };
  const port = {
    readService: async () => structuredClone({ ...cloud.service, trafficStatuses: cloud.service.traffic, terminalCondition: { type: 'Ready', state: 'CONDITION_SUCCEEDED' } }),
    readRevision: async (_p: string, _r: string, _s: string, revision: string) => ({
      name: path(revision), containers: [{ image: IMAGE }],
      conditions: [{ type: 'Ready', state: cloud.ready.has(revision) ? 'CONDITION_SUCCEEDED' : 'CONDITION_FAILED' }],
    }),
    setTraffic: async (_p: string, _r: string, _s: string, etag: string, traffic: readonly { revision?: string; percent: number }[]) => {
      if (etag !== cloud.service.etag) throw new Error('HTTP 412');
      cloud.changes.push(structuredClone(traffic));
      cloud.service.traffic = traffic.map(entry => ({ type: REVISION, revision: entry.revision!, percent: entry.percent }));
      cloud.service.etag = 'etag-3';
    },
  };
  const template = (memory: string) => [{ containers: [{ image: IMAGE, resources: [{ limits: { cpu: '1', memory }, cpu_idle: true }] }] }];

  beforeAll(async () => {
    const { mkdtemp, writeFile } = await import('node:fs/promises');
    const { dirname, join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { GcpOpenTofuStructuralAdapter } = await import('../apps/worker/src/opentofu-runner');
    const { InMemoryStructuralArtifactStore } = await import('../packages/gcp/src/fakes/structural-artifact-store');
    root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-rollout-db-'));
    const store = new InMemoryStructuralArtifactStore();
    const adapter = new GcpOpenTofuStructuralAdapter({
      stateLocation: async () => ({ bucket: 'records', source: 'project', store }),
      workDirectory: root, accessToken: async () => 'user-token',
      describeCredentials: async () => ({ path: '/example/signed-in.json' }),
      serviceRollout: port, sleep: async () => {}, rolloutReadyTimeoutMs: 0,
      execute: async (args: readonly string[], { cwd }: { cwd: string }) => {
        if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), 'pinned provider');
        if (args[0] === 'plan') {
          await writeFile(join(cwd, 'approved.tfplan'), 'exact saved plan');
          return JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 1, remove: 0 } });
        }
        if (args[0] === 'show') {
          const traffic = cloud.service.traffic;
          return JSON.stringify({ format_version: '1.2', planned_values: { root_module: { resources: [] } }, resource_changes: [{
            mode: 'managed', type: 'google_cloud_run_v2_service', address: 'google_cloud_run_v2_service.services["checkout"]',
            change: { actions: ['update'], before: { name: 'checkout', traffic, template: template('512Mi') }, after: { name: 'checkout', traffic, template: template('1Gi') } },
          }] });
        }
        if (args[0] === 'apply') {
          // Cloud Run makes checkout-00002 from the template; it is ready.
          cloud.ready.add('checkout-00002');
          Object.assign(cloud.service, { latestCreatedRevision: path('checkout-00002'), latestReadyRevision: path('checkout-00002'), etag: 'etag-2' });
        }
        return '';
      },
    });
    harness = await createHarness();
    await ensureStructuralQueue(harness.boss);
    await runStructuralWorker(harness.pool, harness.boss, adapter);
  });
  afterAll(async () => {
    await harness?.close();
    if (root) await (await import('node:fs/promises')).rm(root, { recursive: true, force: true });
  });

  it('applies a settings change, moves the traffic to the new revision, and records it in Activity', async () => {
    const target = await harness.targets.register({ projectId: 'example-project', displayName: 'real', defaultRegion: 'us-central1' });
    const env = await applications(harness.pool, DEFAULT_ORGANIZATION_ID).createProjectEnvironment(target.id, { reviewChanges: false, name: 'real', protectionTier: 'standard' }, new Set(['review_changes_off']));
    const { change } = await service().upsertService(env.id, serviceSpec);
    await expect.poll(async () => (await service().getChange(change.id)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('succeeded');
    expect(cloud.changes).toEqual([[{ type: 'revision', revision: 'checkout-00002', percent: 100 }]]);
    const { rows } = await harness.pool.query<{ outcome: string; details: Record<string, unknown> }>(
      `SELECT outcome, details FROM audit_log WHERE details->>'changeId' = $1 AND action = 'structural_service_traffic'`, [change.id]);
    expect(rows).toEqual([{ outcome: 'moved', details: expect.objectContaining({
      serviceName: 'checkout', revision: 'checkout-00002', percent: 100, from: ['checkout-00001'],
      summary: 'Service checkout: Soldeck sent the new revision checkout-00002 the 100% that checkout-00001 served.',
    }) }]);
  });
});
