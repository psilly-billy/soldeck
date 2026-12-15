/**
 * A plan Google was too busy to read for (a per-minute quota, HTTP 429, also after the read's own short
 * retries; seen live from Service Usage while planning a new service) is made again a minute later, a few
 * times, before the change fails with that message. A refusal that is not "try again" fails at once.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OpenTofuEnvironment, PlannedResource } from '../packages/core/src/managed-resources';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { TransientReadError } from '../packages/gcp/src/transient-read';
import { applications } from '../packages/db/src/applications';
import { DEFAULT_ORGANIZATION_ID, runStructuralWorker } from '../packages/db/src/index';
import { managedResources } from '../packages/db/src/managed-resources';
import { PLAN_BUSY_RETRIES } from '../packages/db/src/internal/structural-worker';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const SERVICE_USAGE = 'https://serviceusage.googleapis.com/v1/projects/busy-project/services:batchGet';

/** Fails the plans of the changes named in `busy` the given number of times with Google's per-minute quota answer. */
class BusyTofu extends FakeOpenTofuExecutionAdapter {
  readonly busy = new Map<string, number>();
  readonly refuse = new Set<string>();
  readonly planTries = new Map<string, number>();
  override async planEnvironment(environment: OpenTofuEnvironment, resources: readonly PlannedResource[]) {
    this.planTries.set(environment.changeId, (this.planTries.get(environment.changeId) ?? 0) + 1);
    const left = this.busy.get(environment.changeId) ?? 0;
    if (left > 0) {
      this.busy.set(environment.changeId, left - 1);
      throw new TransientReadError(SERVICE_USAGE, 429);
    }
    if (this.refuse.has(environment.changeId)) throw new Error('Soldeck could not check which APIs are on in busy-project. Google refused.');
    return super.planEnvironment(environment, resources);
  }
}

describe('a plan Google was too busy to read for', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const tofu = new BusyTofu();
  const actor = { actor: 'person@example.test', organizationId: DEFAULT_ORGANIZATION_ID } as const;

  beforeAll(async () => {
    harness = await createHarness();
  });
  afterAll(async () => { await harness?.close(); });

  /** Starts the plan jobs the worker put off by a minute now, as if the minute had passed. */
  const skipWaits = () => harness.pool.query(`UPDATE pgboss.job SET start_after = now()
    WHERE name = 'structural-change' AND state = 'created' AND start_after > now()`);

  it('is made again until it works; after the last try, or for a refusal, the change fails with the message', async () => {
    const target = await harness.targets.register({ projectId: 'busy-project', displayName: 'busy', defaultRegion: 'us-central1' });
    const workspace = applications(harness.pool, actor);
    const resources = managedResources(harness.pool, harness.boss, actor);
    // One change at a time per environment: each case gets its own.
    const changeIn = async (name: string) => {
      const app = await workspace.createApplication({ name });
      const env = await workspace.createEnvironment(app.id,
        { name, protectionTier: 'standard', cloudTargetId: target.id, reviewChanges: true });
      return (await resources.upsertService(env.id, { name, port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0,
        maxInstances: 1, ingress: 'private', computeDriver: 'cloud_run' })).change;
    };
    const recovers = await changeIn('recovers');
    const busyForGood = await changeIn('busyforgood');
    const refused = await changeIn('refused');
    tofu.busy.set(recovers.id, 2);
    tofu.busy.set(busyForGood.id, PLAN_BUSY_RETRIES + 1);
    tofu.refuse.add(refused.id);
    await runStructuralWorker(harness.pool, harness.boss, tofu, async () => {});

    const status = async (id: string) => (await harness.pool.query(
      'SELECT status, error_message FROM structural_changes WHERE id = $1', [id])).rows[0];
    await expect.poll(async () => { await skipWaits(); return (await status(recovers.id)).status; }, { timeout: WAIT_TIME_MS })
      .toBe('awaiting_confirmation');
    expect(await status(recovers.id)).toMatchObject({ error_message: null });
    expect(tofu.planTries.get(recovers.id)).toBe(3);

    await expect.poll(async () => { await skipWaits(); return (await status(busyForGood.id)).status; }, { timeout: WAIT_TIME_MS })
      .toBe('failed');
    expect((await status(busyForGood.id)).error_message).toContain('Google Cloud is limiting requests from your account right now (HTTP 429, a per-minute quota)');
    expect(tofu.planTries.get(busyForGood.id)).toBe(PLAN_BUSY_RETRIES + 1);

    await expect.poll(async () => (await status(refused.id)).status, { timeout: WAIT_TIME_MS }).toBe('failed');
    expect(tofu.planTries.get(refused.id)).toBe(1);
  });
});
