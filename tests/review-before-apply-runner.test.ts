// A change preview that waits for approval changes nothing in Google Cloud: the runner only reads
// which APIs are off and whether the records bucket exists. The APIs it names are turned on when
// the approved plan is applied, and a missing records bucket becomes a setup step of its own.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PREVIEW_MAX_AGE_MS, PreviewOutdatedError, type OpenTofuEnvironment, type PlannedResource,
} from '../packages/core/src/managed-resources';
import type { OwnershipChange } from '../packages/core/src/resource-adoption';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { readMissingGcpApis, recordsBucketSetupPlan } from '../apps/worker/src/opentofu-google-apis';
import { readArtifact, structuralPlanKey } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import {
  RecordsBucketMissingError, type ResolveStateOptions, type StateLocationResolver, type StateTarget,
} from '../apps/worker/src/state-location';
import { ensureProjectStateBucket } from '../apps/worker/src/gcp-state-bucket';
import { StateBucketClaimCheck } from '../apps/worker/src/resource-claim-check';

const mocks = vi.hoisted(() => ({ readCloudRunService: vi.fn() }));
vi.mock('../apps/worker/src/gcp-adoption-reader', async importOriginal => ({
  ...await importOriginal<typeof import('../apps/worker/src/gcp-adoption-reader')>(),
  readCloudRunService: mocks.readCloudRunService,
}));

import { describeLiveService } from '../apps/worker/src/gcp-adoption-reader';
import { adoptedServiceProviderId } from '../apps/worker/src/adoption-plan';
import { GcpResourceAdoptionAdapter } from '../apps/worker/src/resource-adoption-adapter';

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-1', resourceId: 'api',
};
const resources: PlannedResource[] = [{ id: 'api', resourceType: 'service', spec: {
  name: 'public-api', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 5,
  ingress: 'public', computeDriver: 'cloud_run',
} }];
const emptyShow = JSON.stringify({ format_version: '1.2', planned_values: { root_module: { resources: [] } } });
const noChanges = JSON.stringify({ type: 'change_summary', changes: { add: 1, change: 0, remove: 0 } });

let root: string;
beforeEach(async () => { root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-review-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

/** A resolver over one in-memory bucket that records how it was asked. `exists: false` has no bucket yet. */
function resolver(store: InMemoryStructuralArtifactStore, state: { exists: boolean }) {
  const asked: (ResolveStateOptions | undefined)[] = [];
  const created: string[] = [];
  const resolve: StateLocationResolver = async (target: StateTarget, options?: ResolveStateOptions) => {
    asked.push(options);
    if (!state.exists) {
      if (options?.create === false) throw new RecordsBucketMissingError(target.projectId, `${target.projectId}-soldeck-state`);
      state.exists = true;
      created.push(`${target.projectId}-soldeck-state`);
      return { bucket: 'records', source: 'project', store, createdNote: 'Soldeck created the bucket records.' };
    }
    return { bucket: 'records', source: 'project', store };
  };
  return { resolve, asked, created };
}

function runner(stateLocation: StateLocationResolver) {
  const commands: string[] = [];
  const checkApis = vi.fn(async (_project: string, apis: readonly string[]) => [...apis]);
  const listMissingApis = vi.fn(async () => ['run.googleapis.com']);
  const adapter = new GcpOpenTofuStructuralAdapter({
    stateLocation, workDirectory: root, accessToken: async () => 'user-token',
    describeCredentials: async () => ({ path: '/example/signed-in.json' }),
    checkApis, listMissingApis,
    execute: async (args: readonly string[], { cwd }: { cwd: string }) => {
      commands.push(args[0]!);
      if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), 'pinned provider');
      if (args[0] === 'plan') {
        await writeFile(join(cwd, 'approved.tfplan'), 'exact saved plan');
        return noChanges;
      }
      if (args[0] === 'show') return emptyShow;
      return '';
    },
  });
  return { adapter, commands, checkApis, listMissingApis };
}

describe('a preview that waits for approval', () => {
  it('only reads which APIs are off, names them, and turns on exactly those when the plan is applied', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const location = resolver(store, { exists: true });
    const { adapter, commands, checkApis, listMissingApis } = runner(location.resolve);
    const waiting = { ...environment, previewOnly: true, mayCreateRecordsBucket: false };

    const plan = await adapter.planEnvironment(waiting, resources);
    expect(listMissingApis).toHaveBeenCalledWith('example-project', ['iam.googleapis.com', 'run.googleapis.com'], 'user-token');
    expect(checkApis).not.toHaveBeenCalled();
    expect(plan.planOutput).toContain('When you apply this change, Soldeck turns on run.googleapis.com in example-project. It is off now.');
    expect(location.asked[0]).toEqual({ create: false });
    expect(location.created).toEqual([]);
    expect(commands).not.toContain('apply');
    const metadata = JSON.parse((await readArtifact(store, `${structuralPlanKey(environment, plan.planRef)}/plan.json`))!.bytes.toString());
    expect(metadata.apisToTurnOn).toEqual(['run.googleapis.com']);

    await adapter.applyEnvironment(environment, plan.planRef);
    expect(checkApis).toHaveBeenCalledTimes(1);
    expect(checkApis).toHaveBeenCalledWith('example-project', ['run.googleapis.com'], 'user-token');
    expect(commands.at(-1)).toBe('apply');
  });

  it('turns on APIs while planning only when the change does not wait (it was approved when it was requested)', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const { adapter, checkApis, listMissingApis } = runner(resolver(store, { exists: true }).resolve);
    const plan = await adapter.planEnvironment(environment, resources);
    expect(checkApis).toHaveBeenCalledTimes(1);
    expect(listMissingApis).not.toHaveBeenCalled();
    expect(plan.planOutput).toContain('Soldeck turned on iam.googleapis.com in example-project for this change.');
  });

  it('asks for the records bucket as a setup step instead of creating it, and runs no OpenTofu', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const location = resolver(store, { exists: false });
    const { adapter, commands, checkApis } = runner(location.resolve);

    const plan = await adapter.planEnvironment({ ...environment, previewOnly: true, mayCreateRecordsBucket: false }, resources);
    expect(plan.setupRequired).toBe(true);
    expect(plan.planRef).toBe('');
    expect(plan.planOutput).toContain('Approving this step creates the bucket example-project-soldeck-state');
    expect(plan.planOutput).toContain('When you apply this change, Soldeck turns on run.googleapis.com');
    expect(location.created).toEqual([]);
    expect(commands).toEqual([]);
    expect(checkApis).not.toHaveBeenCalled();

    // Once the setup is approved, planning makes the bucket and the real preview, still changing no API.
    const real = await adapter.planEnvironment({ ...environment, previewOnly: true, mayCreateRecordsBucket: true }, resources);
    expect(real.setupRequired).toBeUndefined();
    expect(location.created).toEqual(['example-project-soldeck-state']);
    expect(real.planOutput).toContain('Soldeck created the bucket records.');
    expect(checkApis).not.toHaveBeenCalled();
  });

  it('never creates the records bucket for a destroy preview that waits for approval', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const location = resolver(store, { exists: false });
    const { adapter, commands } = runner(location.resolve);
    await expect(adapter.planEnvironmentDestroy({
      teardownId: 'teardown-1', organizationId: 'org-1', environmentId: 'env-1', environmentName: 'staging',
      cloudTargetId: 'target-1', projectId: 'example-project', region: 'us-central1', managedResources: [],
      mayCreateRecordsBucket: false,
    })).rejects.toThrow('Soldeck has no records bucket in example-project yet');
    expect(location.created).toEqual([]);
    expect(commands).toEqual([]);
  });

  it('describes the setup step in plain words', () => {
    const plan = recordsBucketSetupPlan({ projectId: 'example-project', bucket: 'example-project-soldeck-state' });
    expect(plan).toMatchObject({ setupRequired: true, planRef: '', diffSummary: { toAdd: 0, toChange: 0, toDestroy: 0 } });
    expect(plan.planOutput).toContain('Nothing else changes.');
  });
});

describe('read-only Google calls', () => {
  it('reads which APIs are off with one GET and never asks Google to turn one on', async () => {
    const calls: { url: string; method: string }[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET' });
      return new Response(JSON.stringify({ services: [{ config: { name: 'iam.googleapis.com' }, state: 'ENABLED' }] }), { status: 200 });
    }) as unknown as typeof fetch;
    await expect(readMissingGcpApis('example-project', ['iam.googleapis.com', 'run.googleapis.com'], 'token', { fetchImpl }))
      .resolves.toEqual(['run.googleapis.com']);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'GET' });
    expect(calls[0]!.url).toContain(':batchGet');
  });

  it('finds the records bucket without creating or patching one', async () => {
    const requests: { url: string; method: string }[] = [];
    const tokens = {
      requestJson: vi.fn(async (_project: string | null, url: string, init?: RequestInit) => {
        requests.push({ url, method: init?.method ?? 'GET' });
        if (url.includes('cloudresourcemanager')) return { projectNumber: '123456789' } as never;
        throw Object.assign(new (await import('../packages/gcp/src/gcp-api-error')).GcpApiError('Not found', 404, url));
      }),
    };
    await expect(ensureProjectStateBucket(tokens as never, { projectId: 'example-project', region: 'us-central1' }, { readOnly: true }))
      .resolves.toBeNull();
    expect(requests.every(request => request.method === 'GET')).toBe(true);
  });

  it('checks a claim without creating the records bucket', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const location = resolver(store, { exists: false });
    const pool = { query: vi.fn(async () => ({ rows: [{ installId: 'install-1', ownPreviousInstallIds: [] }], rowCount: 1 })) };
    const check = new StateBucketClaimCheck(pool as never, location.resolve);
    await check.check({
      organizationId: 'org-1', cloudTargetId: 'target-1',
      identity: { projectId: 'example-project', region: 'us-central1', nativeName: 'api' },
    } as unknown as OwnershipChange, { labelEnvironmentId: 'env-1' } as never);
    expect(location.asked).toEqual([{ create: false }]);
    expect(location.created).toEqual([]);
  });
});

describe('an adoption preview in a project without a records bucket', () => {
  const identity = { projectId: 'example-project', region: 'us-central1', nativeName: 'api' };
  const change = {
    id: '00000000-0000-4000-8000-000000000001', organizationId: 'org-1', environmentId: 'env-1',
    managedResourceId: '00000000-0000-4000-8000-000000000002', cloudTargetId: 'target-1', action: 'adopt', identity,
  } as unknown as OwnershipChange;

  it('changes nothing, makes no dry run, and says what confirming sets up first', async () => {
    mocks.readCloudRunService.mockResolvedValue({
      ...describeLiveService(identity, {
        name: adoptedServiceProviderId(identity), uid: 'uid', etag: 'e', ingress: 'INGRESS_TRAFFIC_ALL',
        template: { containers: [{ image: 'example/image', resources: { limits: { cpu: '1', memory: '512Mi' } },
          ports: [{ containerPort: 8080 }] }], scaling: { minInstanceCount: 0, maxInstanceCount: 3 },
          maxInstanceRequestConcurrency: 80, timeout: '300s' },
      }),
      identityVerified: true, fingerprint: 'live-1',
    });
    const store = new InMemoryStructuralArtifactStore();
    const location = resolver(store, { exists: false });
    const adapter = new GcpResourceAdoptionAdapter(location.resolve);
    const { preview, snapshot } = await adapter.plan(change);
    expect(preview.canConfirm).toBe(true);
    expect(preview.setupOnConfirm).toContain('this preview changed nothing and made no dry run');
    expect(snapshot).toMatchObject({ stateVersion: null, bundleDigest: null });
    expect(location.asked).toEqual([{ create: false }]);
    expect(location.created).toEqual([]);
  });
});

describe('a saved preview that waited before it was approved', () => {
  const bucketChange = (labels: Record<string, string>) => JSON.stringify({
    format_version: '1.2', planned_values: { root_module: { resources: [] } },
    resource_changes: [{
      address: 'google_storage_bucket.uploads', mode: 'managed', type: 'google_storage_bucket', name: 'uploads',
      change: { actions: ['update'], before: { name: 'uploads', labels }, after: { name: 'uploads', labels: { team: 'web' } } },
    }],
  });

  /** A runner whose clock is set by the test, and whose live bucket labels can change after the preview. */
  function waitingRunner() {
    const clock = { now: Date.parse('2026-03-01T10:00:00.000Z') };
    const live = { labels: { team: 'web' } as Record<string, string> };
    const commands: string[][] = [];
    const store = new InMemoryStructuralArtifactStore();
    const adapter = new GcpOpenTofuStructuralAdapter({
      stateLocation: resolver(store, { exists: true }).resolve, workDirectory: root, now: () => clock.now,
      accessToken: async () => 'user-token', describeCredentials: async () => ({ path: '/example/signed-in.json' }),
      checkApis: async () => [], listMissingApis: async () => [],
      execute: async (args: readonly string[], { cwd }: { cwd: string }) => {
        commands.push([...args]);
        if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), 'pinned provider');
        if (args[0] === 'plan') {
          const out = args.find(arg => arg.startsWith('-out='))!.slice(5);
          await writeFile(join(cwd, out), JSON.stringify(live.labels));
          return noChanges;
        }
        if (args[0] === 'show') {
          const { readFile } = await import('node:fs/promises');
          return bucketChange(JSON.parse(await readFile(join(cwd, args.at(-1)!), 'utf8')));
        }
        return '';
      },
    });
    return { adapter, clock, live, commands };
  }
  const applied = (commands: string[][]) => commands.some(args => args[0] === 'apply');
  const rechecked = (commands: string[][]) => commands.some(args => args.includes('-out=recheck.tfplan'));

  it('is checked against Google Cloud first, and is not applied when what it read has changed since', async () => {
    const { adapter, clock, live, commands } = waitingRunner();
    const plan = await adapter.planEnvironment({ ...environment, previewOnly: true }, resources);
    live.labels = { team: 'web', owner: 'someone-else' };
    clock.now += 2 * 60_000;
    const error = await adapter.applyEnvironment(environment, plan.planRef).then(() => null, (failure: Error) => failure);
    expect(error).toBeInstanceOf(PreviewOutdatedError);
    expect(error!.message).toBe('Bucket uploads changed in Google Cloud after the preview was made. Nothing was applied. ' +
      'Soldeck makes a new preview of the change; review it again.');
    expect(applied(commands)).toBe(false);
  });

  it('is applied when Google Cloud still matches it', async () => {
    const { adapter, clock, commands } = waitingRunner();
    const plan = await adapter.planEnvironment({ ...environment, previewOnly: true }, resources);
    clock.now += 2 * 60_000;
    await adapter.applyEnvironment(environment, plan.planRef);
    expect(rechecked(commands)).toBe(true);
    expect(applied(commands)).toBe(true);
  });

  it('is applied without a second plan when it is approved within a minute', async () => {
    const { adapter, clock, commands } = waitingRunner();
    const plan = await adapter.planEnvironment(environment, resources);
    clock.now += 5_000;
    await adapter.applyEnvironment(environment, plan.planRef);
    expect(rechecked(commands)).toBe(false);
    expect(applied(commands)).toBe(true);
  });

  it('is not applied at all once it is more than 7 days old, and says why', async () => {
    const { adapter, clock, commands } = waitingRunner();
    const plan = await adapter.planEnvironment({ ...environment, previewOnly: true }, resources);
    clock.now += PREVIEW_MAX_AGE_MS + 60_000;
    commands.length = 0;
    await expect(adapter.applyEnvironment(environment, plan.planRef)).rejects.toThrow(
      'This preview is more than 7 days old, so Soldeck does not apply it. Nothing was applied.');
    expect(commands.some(args => args[0] === 'plan' || args[0] === 'apply')).toBe(false);
  });
});

describe('the records bucket found for a preview', () => {
  it('is not patched when its old-version cleanup rule has drifted: a read-only lookup only reads', async () => {
    const requests: { url: string; method: string }[] = [];
    const tokens = {
      requestJson: vi.fn(async (_project: string | null, url: string, init?: RequestInit) => {
        requests.push({ url, method: init?.method ?? 'GET' });
        if (url.includes('cloudresourcemanager')) return { projectNumber: '123456789' } as never;
        // Ours, private and versioned, but without the cleanup rule.
        return {
          name: 'example-project-soldeck-state', projectNumber: '123456789', versioning: { enabled: true },
          iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: 'enforced' },
          labels: { 'soldeck-system': 'true' },
        } as never;
      }),
    };
    const found = await ensureProjectStateBucket(tokens as never, { projectId: 'example-project', region: 'us-central1' }, { readOnly: true });
    expect(found).toMatchObject({ bucket: 'example-project-soldeck-state' });
    expect(requests.map(request => request.method)).toEqual(['GET', 'GET']);
  });
});

describe('a saved destroy preview that waited before it was approved', () => {
  const destroyView = (labels: Record<string, string>) => JSON.stringify({
    format_version: '1.2', planned_values: { root_module: { resources: [] } },
    resource_changes: [{
      address: 'google_storage_bucket.uploads', mode: 'managed', type: 'google_storage_bucket', name: 'uploads',
      change: { actions: ['delete'], before: { name: 'uploads', labels, force_destroy: true }, after: null },
    }],
  });
  const teardown = {
    teardownId: 'teardown-1', organizationId: 'org-1', environmentId: 'env-1', environmentName: 'staging',
    cloudTargetId: 'target-1', projectId: 'example-project', region: 'us-central1', managedResources: [],
  };

  function destroyRunner() {
    const clock = { now: Date.parse('2026-03-01T10:00:00.000Z') };
    const live = { labels: { team: 'web' } as Record<string, string> };
    const commands: string[][] = [];
    const store = new InMemoryStructuralArtifactStore();
    const adapter = new GcpOpenTofuStructuralAdapter({
      stateLocation: resolver(store, { exists: true }).resolve, workDirectory: root, now: () => clock.now,
      accessToken: async () => 'user-token', describeCredentials: async () => ({ path: '/example/signed-in.json' }),
      execute: async (args: readonly string[], { cwd }: { cwd: string }) => {
        commands.push([...args]);
        if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), 'pinned provider');
        if (args[0] === 'plan') {
          await writeFile(join(cwd, args.find(arg => arg.startsWith('-out='))!.slice(5)), JSON.stringify(live.labels));
          return '';
        }
        if (args[0] === 'show') {
          const { readFile } = await import('node:fs/promises');
          return destroyView(JSON.parse(await readFile(join(cwd, args.at(-1)!), 'utf8')));
        }
        return '';
      },
    });
    return { adapter, clock, live, commands };
  }

  it('is checked against Google Cloud before it destroys, and refused when what it read has changed since', async () => {
    const { adapter, clock, live, commands } = destroyRunner();
    const plan = await adapter.planEnvironmentDestroy({ ...teardown, mayCreateRecordsBucket: false });
    live.labels = { team: 'web', owner: 'someone-else' };
    clock.now += 2 * 60_000;
    const error = await adapter.verifyEnvironmentDestroyPlan(teardown, plan).then(() => null, (failure: Error) => failure);
    expect(error).toBeInstanceOf(PreviewOutdatedError);
    expect(error!.message).toBe('Bucket uploads changed in Google Cloud after the destroy preview was made. Nothing was destroyed. ' +
      'Soldeck makes a new destroy preview; review it again.');
    expect(commands.some(args => args[0] === 'apply' || args[0] === 'destroy')).toBe(false);
  });

  it('passes the check when Google Cloud still matches it', async () => {
    const { adapter, clock, commands } = destroyRunner();
    const plan = await adapter.planEnvironmentDestroy({ ...teardown, mayCreateRecordsBucket: false });
    clock.now += 2 * 60_000;
    await adapter.verifyEnvironmentDestroyPlan(teardown, plan);
    expect(commands.some(args => args.includes('-out=recheck.tfplan'))).toBe(true);
  });

  it('is refused once it is more than 7 days old, without another plan', async () => {
    const { adapter, clock, commands } = destroyRunner();
    const plan = await adapter.planEnvironmentDestroy({ ...teardown, mayCreateRecordsBucket: false });
    clock.now += PREVIEW_MAX_AGE_MS + 60_000;
    commands.length = 0;
    await expect(adapter.verifyEnvironmentDestroyPlan(teardown, plan)).rejects.toThrow(
      'This destroy preview is more than 7 days old, so Soldeck does not destroy with it. Nothing was destroyed.');
    expect(commands.some(args => args[0] === 'plan')).toBe(false);
  });
});
