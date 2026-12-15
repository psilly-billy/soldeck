/**
 * How an ownership change ends when something unexpected happens: a defect in Soldeck is not shown
 * as a Google or records problem, a change that went stale after the import began keeps its reason
 * and is logged, and a preview cancelled meanwhile stops OpenTofu and saves nothing.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OwnershipChange, OwnershipChangeStatus } from '../packages/core/src/resource-adoption';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import { createHarness } from './harness';

const credentials = vi.hoisted(() => ({ describe: vi.fn(), token: vi.fn() }));
vi.mock('../packages/gcp/src/gcp-user-credentials', async original => ({
  ...(await original<typeof import('../packages/gcp/src/gcp-user-credentials')>()),
  describeCredentials: credentials.describe,
  getUserAccessToken: credentials.token,
}));

import { GcpResourceAdoptionAdapter, OwnershipFailure, StaleOwnershipPreview } from '../apps/worker/src/resource-adoption-adapter';
import { FakeResourceAdoptionAdapter } from '../apps/worker/src/fakes/resource-adoption-adapter';
import { runResourceAdoptionWorker } from '../apps/worker/src/resource-adoption-worker';
import { GcpCredentialsError } from '../packages/gcp/src/gcp-user-credentials';
import { applications, DEFAULT_ORGANIZATION_ID, resourceAdoption } from '../packages/db/src/index';
import { WAIT_TIME_MS } from './wait-time';

const org = DEFAULT_ORGANIZATION_ID;
const change: OwnershipChange = {
  id: 'change-1', organizationId: 'org-1', cloudTargetId: 'target-1', environmentId: 'env-1', externalResourceId: 'ext-1',
  managedResourceId: 'res-1', action: 'release', status: 'executing',
  identity: { projectId: 'example-project', region: 'us-central1', nativeName: 'web' },
  createdAt: '2026-01-01T00:00:00.000Z', preview: null, previewDigest: null, expiresAt: null, completedAt: null, errorMessage: null,
};
const snapshot = { fingerprint: 'fp', stateVersion: null, bundleDigest: null };

describe('a defect in Soldeck during an ownership change', () => {
  beforeEach(() => {
    credentials.describe.mockReset();
    credentials.token.mockReset();
  });

  it('is not shown as a records problem: a TypeError of Soldeck stays unforeseen', async () => {
    const store = new InMemoryStructuralArtifactStore();
    store.get = async () => { throw new TypeError("Cannot read properties of undefined (reading 'bucket')"); };
    const error = await new GcpResourceAdoptionAdapter('example-records', store).inspect(change, snapshot).then(() => null, e => e as Error);
    expect(error).toBeInstanceOf(TypeError);
    expect(error).not.toBeInstanceOf(OwnershipFailure);
  });

  it('a records bucket that cannot be reached still is a records problem, with its reason', async () => {
    for (const failure of [new Error('GCS object read returned HTTP 403.'), new TypeError('fetch failed')]) {
      const store = new InMemoryStructuralArtifactStore();
      store.get = async () => { throw failure; };
      const error = await new GcpResourceAdoptionAdapter('example-records', store).inspect(change, snapshot).then(() => null, e => e as Error);
      expect(error).toBeInstanceOf(OwnershipFailure);
      expect(error?.message).toBe(`Soldeck could not use its records bucket for this service. ${failure.message}`);
    }
  });

  it('is not shown as an OpenTofu problem: a TypeError while the run is prepared stays unforeseen', async () => {
    credentials.describe.mockRejectedValue(new TypeError("Cannot read properties of undefined (reading 'path')"));
    const adapter = new GcpResourceAdoptionAdapter('example-records', new InMemoryStructuralArtifactStore());
    const error = await adapter.mutate(change, snapshot).then(() => null, e => e as Error);
    expect(error).toBeInstanceOf(TypeError);

    // A sign-in problem at the same point is one the user can act on (here: the token for init).
    credentials.describe.mockResolvedValue({ source: 'metadata_server', path: null, fileType: null, quotaProject: null });
    credentials.token.mockImplementation(() => Promise.reject(new GcpCredentialsError('Your Google sign-in has expired or was revoked.', 401)));
    const shown = await adapter.mutate(change, snapshot).then(() => null, e => e as Error);
    expect(shown).toBeInstanceOf(OwnershipFailure);
    expect(shown?.message).toBe('Your Google sign-in has expired or was revoked.');
  });
});

describe('the worker', () => {
  const REGION = 'us-central1';
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let target: string;
  let logged: ReturnType<typeof vi.spyOn>;
  /** What the adapter does, by service name. */
  const plans = new Map<string, (signal?: AbortSignal) => Promise<void>>();
  const mutations = new Map<string, () => Promise<void>>();

  class ScriptedAdapter extends FakeResourceAdoptionAdapter {
    override async plan(planned: OwnershipChange, signal?: AbortSignal) {
      await plans.get(planned.identity.nativeName)?.(signal);
      return super.plan(planned);
    }
    override async mutate(...args: Parameters<FakeResourceAdoptionAdapter['mutate']>) {
      const scripted = mutations.get(args[0].identity.nativeName);
      if (scripted) return scripted();
      return super.mutate(...args);
    }
  }

  beforeAll(async () => {
    harness = await createHarness();
    target = (await harness.targets.register({ projectId: 'example-outcomes', displayName: 'Outcomes', defaultRegion: REGION })).id;
    await runResourceAdoptionWorker(harness.pool, harness.boss, new ScriptedAdapter(), undefined, { cancelCheckMs: 100 });
  });
  afterAll(async () => { await harness?.close(); });
  beforeEach(() => { logged = vi.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => { logged.mockRestore(); });

  async function setup(name: string) {
    const app = applications(harness.pool, org);
    const application = await app.createApplication({ name: 'App ' + name });
    const environment = await app.createEnvironment(application.id, { name, protectionTier: 'standard', cloudTargetId: target });
    const { rows: [external] } = await harness.pool.query<{ id: string }>(`INSERT INTO external_resources
      (organization_id, cloud_target_id, resource_type, native_name, region) VALUES ($1,$2,'service',$3,$4) RETURNING id`,
    [org, target, name, REGION]);
    const service = resourceAdoption(harness.pool, harness.boss, { organizationId: org, actor: 'owner@example.com' });
    const wait = async (id: string, status: OwnershipChangeStatus) => {
      await expect.poll(async () => (await service.read(id)).status, { timeout: WAIT_TIME_MS }).toBe(status);
      return service.read(id);
    };
    return { service, wait, request: () => service.adopt(external.id, randomUUID(), environment.id) };
  }
  const logLines = (id: string) => (logged.mock.calls as unknown[][]).map(call => call.map(String).join(' ')).filter(line => line.includes(id));

  it('keeps the reason of a change that went stale after the import began, and logs it', async () => {
    mutations.set('stale-at-import', async () => {
      throw new StaleOwnershipPreview('The service or its isolated state changed. Request a new preview.');
    });
    const subject = await setup('stale-at-import');
    const requested = await subject.request();
    const planned = await subject.wait(requested.id, 'awaiting_confirmation');
    await subject.service.transition(requested.id, 'confirm', { previewDigest: planned.previewDigest! });
    const stopped = await subject.wait(requested.id, 'recovery_required');
    expect(stopped.errorMessage).toBe('The isolated state change needs administrator reconciliation. '
      + 'The service or its isolated state changed. Request a new preview.');
    const lines = logLines(requested.id);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('The service or its isolated state changed.');
  });

  it('stops a preview that is cancelled meanwhile, and nothing is stored or logged for it', async () => {
    let seen: AbortSignal | undefined;
    plans.set('cancelled-preview', signal => new Promise<void>((_, reject) => {
      seen = signal;
      signal?.addEventListener('abort', () => reject(new OwnershipFailure('OpenTofu plan was stopped before it finished.')), { once: true });
    }));
    const subject = await setup('cancelled-preview');
    const requested = await subject.request();
    await expect.poll(() => seen, { timeout: WAIT_TIME_MS }).toBeDefined();
    expect(seen!.aborted).toBe(false);
    await subject.service.transition(requested.id, 'cancel');
    await expect.poll(() => seen!.aborted, { timeout: WAIT_TIME_MS }).toBe(true);
    const cancelled = await subject.wait(requested.id, 'cancelled');
    expect(cancelled.errorMessage).toBeNull();
    expect(logLines(requested.id)).toEqual([]);
  });
});
