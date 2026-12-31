// Both OpenTofu runners must create their working folder and every file in it for this user only.
// The modes mean nothing on Windows, so this file does not read them back: it watches what the
// runners ask of the file system. A folder made without the private mode, or a file written or
// copied without it, fails here on every system.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenTofuEnvironment, PlannedResource } from '../packages/core/src/managed-resources';
import type { OwnershipChange } from '../packages/core/src/resource-adoption';
import { adoptedServiceAddress, adoptedServiceProviderId } from '../apps/worker/src/adoption-plan';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import { planTimeLock, planWithLock } from './tofu-plan-fixture';

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  getUserAccessToken: vi.fn(),
  describeCredentials: vi.fn(),
  readCloudRunService: vi.fn(),
  /** What the code under test asked of the file system, in order. */
  asked: [] as { call: 'mkdir' | 'mkdtemp' | 'chmod' | 'writeFile' | 'copyFile'; path: string; mode?: number }[],
}));

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const modeOf = (options: unknown) => typeof options === 'object' && options !== null
    ? (options as { mode?: number }).mode : typeof options === 'number' ? options : undefined;
  return {
    ...actual,
    mkdir: async (path: string, options?: unknown) => {
      mocks.asked.push({ call: 'mkdir', path: String(path), mode: modeOf(options) });
      return actual.mkdir(path, options as Parameters<typeof actual.mkdir>[1]);
    },
    mkdtemp: async (prefix: string) => {
      const folder = await actual.mkdtemp(prefix);
      mocks.asked.push({ call: 'mkdtemp', path: folder });
      return folder;
    },
    chmod: async (path: string, mode: number) => {
      mocks.asked.push({ call: 'chmod', path: String(path), mode: Number(mode) });
      return actual.chmod(path, mode);
    },
    writeFile: async (path: string, data: string | Uint8Array, options?: unknown) => {
      mocks.asked.push({ call: 'writeFile', path: String(path), mode: modeOf(options) });
      return actual.writeFile(path, data, options as Parameters<typeof actual.writeFile>[2]);
    },
    copyFile: async (source: string, target: string) => {
      mocks.asked.push({ call: 'copyFile', path: String(target) });
      return actual.copyFile(source, target);
    },
  };
});
vi.mock('node:child_process', () => ({ execFile: mocks.execFile, spawnSync: vi.fn() }));
vi.mock('../packages/gcp/src/gcp-user-credentials', () => ({
  getUserAccessToken: mocks.getUserAccessToken,
  describeCredentials: mocks.describeCredentials,
}));
vi.mock('../apps/worker/src/gcp-adoption-reader', () => ({
  readCloudRunService: mocks.readCloudRunService,
  describeLiveService: vi.fn(),
}));

import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { GcpResourceAdoptionAdapter } from '../apps/worker/src/resource-adoption-adapter';

const FOLDER = 0o700;
const FILE = 0o600;

/**
 * What must hold for a working folder: it was made by one `mkdtemp`, set to this user only, and every
 * file the runner put in it was set to this user only after it was written or copied.
 */
function expectPrivate(folder: string, files: readonly string[]) {
  const made = mocks.asked.filter(entry => entry.call === 'mkdtemp' && entry.path === folder);
  expect(made, `one mkdtemp for ${folder}`).toHaveLength(1);
  expect(mocks.asked, 'the folder is set to this user only').toContainEqual({ call: 'chmod', path: folder, mode: FOLDER });

  const inside = mocks.asked.filter(entry => (entry.call === 'writeFile' || entry.call === 'copyFile') && entry.path.startsWith(folder + sep));
  expect(inside.map(entry => basename(entry.path)).sort()).toEqual([...files].sort());
  for (const entry of inside) {
    if (entry.call === 'writeFile') expect(entry.mode, `${basename(entry.path)} is written with the private mode`).toBe(FILE);
    const position = mocks.asked.indexOf(entry);
    const setAfterwards = mocks.asked.slice(position + 1)
      .some(later => later.call === 'chmod' && later.path === entry.path && later.mode === FILE);
    expect(setAfterwards, `${basename(entry.path)} is set to this user only after it is put there`).toBe(true);
  }
  // Nothing in the folder is ever given another mode.
  for (const entry of mocks.asked.filter(item => item.call === 'chmod' && item.path.startsWith(folder))) {
    expect(entry.mode).toBe(entry.path === folder ? FOLDER : FILE);
  }
}

let root: string;

beforeEach(() => {
  mocks.asked.length = 0;
  for (const mock of [mocks.execFile, mocks.getUserAccessToken, mocks.describeCredentials, mocks.readCloudRunService]) mock.mockReset();
  mocks.describeCredentials.mockResolvedValue({ source: 'gcloud_file', path: '/example/adc.json', fileType: 'authorized_user', quotaProject: null });
  mocks.getUserAccessToken.mockResolvedValue('example-token');
  root = mkdtempSync(join(tmpdir(), 'soldeck-folders-test-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('the working folder of an ownership change', () => {
  const identity = { projectId: 'example-project', region: 'us-central1', nativeName: 'web' };
  const change: OwnershipChange = {
    id: 'change-adopt-1', organizationId: 'org-1', cloudTargetId: 'target-1', environmentId: 'env-1',
    externalResourceId: 'ext-1', managedResourceId: 'res-1', action: 'adopt', status: 'planning', identity,
    createdAt: '2026-01-01T00:00:00.000Z',
    preview: null, previewDigest: null, expiresAt: null, completedAt: null, errorMessage: null,
  };
  const planJson = JSON.stringify({
    format_version: '1.2',
    resource_changes: [{
      address: adoptedServiceAddress, mode: 'managed', type: 'google_cloud_run_v2_service',
      provider_name: 'registry.opentofu.org/hashicorp/google',
      change: {
        actions: ['no-op'], importing: { id: adoptedServiceProviderId(identity) },
        after: { project: identity.projectId, location: identity.region, name: identity.nativeName },
      },
    }],
  });

  it('is private while the preview is made and while the approved plan is applied', async () => {
    mocks.readCloudRunService.mockResolvedValue({
      identityVerified: true, fingerprint: 'fp-initial',
      spec: {
        name: identity.nativeName, port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 10,
        ingress: 'public', computeDriver: 'cloud_run',
      },
      dependencies: [], limitations: [],
    });
    const folders: string[] = [];
    type Callback = (error: Error | null, stdout?: string, stderr?: string) => void;
    // Stands in for the OpenTofu program. What it writes itself is not the runner's doing, so it
    // writes with the synchronous functions, which this file does not watch.
    mocks.execFile.mockImplementation((_file: string, args: string[], options: { cwd: string }, callback: Callback) => {
      if (!folders.includes(options.cwd)) folders.push(options.cwd);
      if (args[0] === 'plan') writeFileSync(join(options.cwd, 'adopt.tfplan'), 'binary-plan');
      callback(null, args[0] === 'show' ? planJson : '', '');
      return { pid: undefined, kill: vi.fn() };
    });

    const adapter = new GcpResourceAdoptionAdapter('soldeck-state', new InMemoryStructuralArtifactStore());
    const { snapshot } = await adapter.plan(change);
    expect(folders).toHaveLength(1);
    expect(dirname(folders[0])).toBe(tmpdir());
    expect(basename(folders[0])).toMatch(/^soldeck-adopted-service-/);
    expectPrivate(folders[0], ['.terraform.lock.hcl', 'main.tf']);
    expect(existsSync(folders[0])).toBe(false);

    await adapter.mutate({ ...change, status: 'executing' }, snapshot);
    expect(folders).toHaveLength(2);
    expect(mocks.execFile.mock.calls.map(call => (call[1] as string[])[0])).toEqual(['init', 'plan', 'show', 'init', 'show', 'apply']);
    // Both inits install only a provider whose hashes the committed lock file names.
    for (const call of mocks.execFile.mock.calls.filter(call => (call[1] as string[])[0] === 'init')) {
      expect(call[1]).toContain('-lockfile=readonly');
    }
    // The approved plan comes from the records and is written into the new folder by the runner.
    expectPrivate(folders[1], ['.terraform.lock.hcl', 'adopt.tfplan', 'main.tf']);
    expect(existsSync(folders[1])).toBe(false);
  });
  it('applies the approved plan with the lock file the plan was made with, not the committed one', async () => {
    mocks.readCloudRunService.mockResolvedValue({
      identityVerified: true, fingerprint: 'fp-initial',
      spec: {
        name: identity.nativeName, port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 10,
        ingress: 'public', computeDriver: 'cloud_run',
      },
      dependencies: [], limitations: [],
    });
    const committed = readFileSync(join(process.cwd(), 'infra/opentofu/adopted-service/.terraform.lock.hcl'), 'utf8');
    const locksAtInit: string[] = [];
    type Callback = (error: Error | null, stdout?: string, stderr?: string) => void;
    mocks.execFile.mockImplementation((_file: string, args: string[], options: { cwd: string }, callback: Callback) => {
      if (args[0] === 'init') {
        locksAtInit.push(readFileSync(join(options.cwd, '.terraform.lock.hcl'), 'utf8'));
        // The plan file is already in the folder when OpenTofu prepares it for the apply.
        if (locksAtInit.length === 2) expect(existsSync(join(options.cwd, 'adopt.tfplan'))).toBe(true);
      }
      // OpenTofu stores the lock file it planned with inside the plan (here: one made by an older Soldeck).
      if (args[0] === 'plan') writeFileSync(join(options.cwd, 'adopt.tfplan'), planWithLock());
      callback(null, args[0] === 'show' ? planJson : '', '');
      return { pid: undefined, kill: vi.fn() };
    });

    const adapter = new GcpResourceAdoptionAdapter('soldeck-state', new InMemoryStructuralArtifactStore());
    const { snapshot } = await adapter.plan(change);
    await adapter.mutate({ ...change, status: 'executing' }, snapshot);
    expect(locksAtInit).toEqual([committed, planTimeLock]);
    expect(planTimeLock).not.toBe(committed);
  });
});

describe('the working folder of an Environment change', () => {
  const environment: OpenTofuEnvironment = {
    organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
    changeId: 'change-1', resourceId: 'api',
  };
  const resources: PlannedResource[] = [{ id: 'api', resourceType: 'service', spec: {
    name: 'public-api', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 5,
    ingress: 'public', computeDriver: 'cloud_run',
  } }];

  it('is private, and so is the folder it is made in', async () => {
    const folders: string[] = [];
    const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
      if (!folders.includes(cwd)) folders.push(cwd);
      if (args[0] === 'plan') {
        writeFileSync(join(cwd, 'approved.tfplan'), 'binary plan');
        return JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 0, remove: 0 } });
      }
      if (args[0] === 'show') return JSON.stringify({ format_version: '1.2', planned_values: { root_module: { resources: [] } } });
      return '';
    });
    const runs = join(root, 'runs');
    const adapter = new GcpOpenTofuStructuralAdapter({
      stateBucket: 'state', artifactStore: new InMemoryStructuralArtifactStore(), workDirectory: runs, execute,
      accessToken: async () => 'token', describeCredentials: async () => ({ path: '/example/adc.json' }),
    });
    await adapter.planEnvironment(environment, resources);

    expect(execute.mock.calls.map(call => call[0][0])).toContain('plan');
    expect(folders).toHaveLength(1);
    expect(dirname(folders[0])).toBe(runs);
    expect(basename(folders[0])).toMatch(/^soldeck-tofu-/);
    // The folder the working folders are made in is new here: it is made for this user only too.
    expect(mocks.asked).toContainEqual({ call: 'mkdir', path: runs, mode: FOLDER });
    const files = mocks.asked.filter(entry => (entry.call === 'writeFile' || entry.call === 'copyFile') && entry.path.startsWith(folders[0] + sep))
      .map(entry => basename(entry.path));
    // The module is copied and the variables are written by the runner.
    expect([...files].sort()).toEqual(['.terraform.lock.hcl', 'cdn.tf', 'firewall.tf', 'main.tf', 'monitoring.tf', 'outputs.tf', 'pubsub.tf', 'terraform.tfvars.json', 'variables.tf', 'versions.tf']);
    expectPrivate(folders[0], files);
  });
});
