/**
 * The OpenTofu provider: pinned by a committed lock file, checked on every `init`, and downloaded
 * once into Soldeck's own cache instead of once per working folder.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenTofuEnvironment, PlannedResource } from '../packages/core/src/managed-resources';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { artifactDigest, artifactJson, readArtifact, structuralPlanKey } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import { initTofuSession, type TofuCommandOptions } from '../apps/worker/src/tofu-command';
import {
  CACHE_LOCK_NAME, CACHE_LOCK_STALE_MS, CACHE_TAKEOVER_NAME, defaultProviderCacheDir, lockFileOfPlan, parseLockFile, providerFolderHash,
  repairProviderCache, takeOverStaleLock, withProviderCache,
} from '../apps/worker/src/tofu-provider-cache';
import { planTimeLock, planWithLock, zipOf } from './tofu-plan-fixture';

const root = fileURLToPath(new URL('../', import.meta.url));

const modules = ['serverless-core', 'adopted-service'];

let scratch: string;
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'soldeck-provider-cache-test-'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('the committed provider lock files', () => {
  it.each(modules)('%s has a lock file in git that pins the provider version of the module, for every platform', async module => {
    const folder = join(root, 'infra', 'opentofu', module);
    const lock = await readFile(join(folder, '.terraform.lock.hcl'), 'utf8');
    // Not ignored by git: a user's checkout carries it.
    expect(() => execFileSync('git', ['check-ignore', '-q', join(folder, '.terraform.lock.hcl')], { cwd: root })).toThrow();
    const sources = (await Promise.all(['versions.tf', 'main.tf'].map(file => readFile(join(folder, file), 'utf8').catch(() => ''))))
      .join('\n');
    const version = /source\s*=\s*"hashicorp\/google"\s*\n\s*version\s*=\s*"([^"]+)"/.exec(sources)?.[1];
    expect(version).toBeTruthy();
    const [provider, ...others] = parseLockFile(lock);
    expect(others).toEqual([]);
    expect(provider).toMatchObject({ address: 'registry.opentofu.org/hashicorp/google', version });
    // One h1 hash per platform the registry publishes (at least Linux, macOS and Windows on amd64 and arm64)
    // and the registry's zip checksums.
    expect(provider!.h1.length).toBeGreaterThanOrEqual(5);
    expect((lock.match(/"zh:[0-9a-f]{64}"/g) ?? []).length).toBeGreaterThanOrEqual(5);
  });

  it('is the same for both modules (one provider download serves both)', async () => {
    const [core, adopted] = await Promise.all(modules.map(module => readFile(join(root, 'infra', 'opentofu', module, '.terraform.lock.hcl'), 'utf8')));
    expect(parseLockFile(adopted!)).toEqual(parseLockFile(core!));
  });
});

describe('the h1 hash of a provider folder', () => {
  it('is computed like OpenTofu does (Go dirhash Hash1)', async () => {
    // Expected value computed with sha256sum and base64 over the same files, independently of this code.
    await mkdir(join(scratch, 'sub'));
    await writeFile(join(scratch, 'terraform-provider-example'), 'provider binary');
    await writeFile(join(scratch, 'sub', 'README.md'), 'notes\n');
    await writeFile(join(scratch, 'LICENSE'), '');
    expect(await providerFolderHash(scratch)).toBe('h1:7t38z29Tz1cGHdUVr1v59YNVO/EKF0bbu+vQQNeyihY=');
  });
});

/** A cache with one provider folder, and a lock file that names its hash. */
async function cacheWithProvider() {
  const cache = join(scratch, 'cache');
  const entry = join(cache, 'registry.opentofu.org', 'hashicorp', 'google', '7.21.0', 'linux_amd64');
  await mkdir(entry, { recursive: true });
  await writeFile(join(entry, 'terraform-provider-google'), 'the real provider');
  const lock = `provider "registry.opentofu.org/hashicorp/google" {
  version     = "7.21.0"
  constraints = "7.21.0"
  hashes = [
    "${await providerFolderHash(entry)}",
    "h1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    "zh:${'0'.repeat(64)}",
  ]
}
`;
  return { cache, entry, lock };
}

describe('repairing the cache', () => {
  it('keeps a provider folder that matches the lock file', async () => {
    const { cache, entry, lock } = await cacheWithProvider();
    expect(await repairProviderCache(cache, lock)).toEqual([]);
    expect(existsSync(entry)).toBe(true);
  });

  it.each([
    ['a changed file', (entry: string) => writeFile(join(entry, 'terraform-provider-google'), 'the real pro')],
    ['a missing file (an unpacking cut off half way)', (entry: string) => rm(join(entry, 'terraform-provider-google'))],
    ['an extra file', (entry: string) => writeFile(join(entry, 'planted'), 'x')],
  ])('removes a provider folder with %s', async (_name, damage) => {
    const { cache, entry, lock } = await cacheWithProvider();
    await damage(entry);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await repairProviderCache(cache, lock)).toEqual(['registry.opentofu.org/hashicorp/google/7.21.0/linux_amd64']);
    expect(existsSync(entry)).toBe(false);
    warn.mockRestore();
  });

  it('leaves providers and versions the lock file does not name', async () => {
    const { cache, lock } = await cacheWithProvider();
    const other = join(cache, 'registry.opentofu.org', 'hashicorp', 'google', '6.0.0', 'linux_amd64');
    await mkdir(other, { recursive: true });
    await writeFile(join(other, 'anything'), 'x');
    expect(await repairProviderCache(cache, lock)).toEqual([]);
    expect(existsSync(other)).toBe(true);
  });
});

/** A stand-in for `tofu`: records each command and its environment. */
function standIn(init: (options: TofuCommandOptions) => Promise<void> = async () => {}) {
  const calls: { args: readonly string[]; env: Readonly<Record<string, string>> }[] = [];
  const execute = vi.fn(async (args: readonly string[], options: TofuCommandOptions) => {
    calls.push({ args, env: options.env });
    if (args[0] === 'init') await init(options);
    return '';
  });
  return { calls, execute };
}

const session = (cwd: string, execute: ReturnType<typeof standIn>['execute'], providerCacheDir?: string | null, signal?: AbortSignal) =>
  initTofuSession({
    cwd, bucket: 'example-records', prefix: 'example/prefix', readonlyLockfile: true, execute,
    describeCredentials: async () => ({ path: '/example/adc.json' }), accessToken: async () => 'token',
    ...(providerCacheDir !== undefined ? { providerCacheDir } : {}), ...(signal ? { signal } : {}),
  });

describe('init and the provider cache', () => {
  it('gives init Soldeck\'s cache folder, never the worker\'s own setting, and no other command', async () => {
    vi.stubEnv('TF_PLUGIN_CACHE_DIR', '/the/users/own/cache');
    const cache = join(scratch, 'cache');
    const { calls, execute } = standIn();
    const tofu = await session(scratch, execute, cache);
    await tofu(['plan']);
    expect(calls.map(call => [call.args[0], call.env.TF_PLUGIN_CACHE_DIR])).toEqual([['init', cache], ['plan', undefined]]);
    expect(calls[0]!.args).toContain('-lockfile=readonly');
    expect(existsSync(cache)).toBe(true);
  });

  it('uses the checkout\'s own cache folder by default with the real program', () => {
    vi.stubEnv('SOLDECK_PROVIDER_CACHE_DIR', '');
    expect(defaultProviderCacheDir()).toBe(join(root, '.local', 'opentofu-providers'));
    vi.stubEnv('SOLDECK_PROVIDER_CACHE_DIR', join(scratch, 'elsewhere'));
    expect(defaultProviderCacheDir()).toBe(join(scratch, 'elsewhere'));
  });

  it('runs one init at a time per cache folder (OpenTofu\'s cache is not safe for parallel writes)', async () => {
    const cache = join(scratch, 'cache');
    let running = 0;
    let most = 0;
    const { execute } = standIn(async () => {
      running++;
      most = Math.max(most, running);
      await new Promise(resolve => setTimeout(resolve, 30));
      running--;
    });
    const folders = await Promise.all([1, 2, 3, 4].map(async index => {
      const folder = join(scratch, `work-${index}`);
      await mkdir(folder);
      return folder;
    }));
    await Promise.all(folders.map(folder => session(folder, execute, cache)));
    expect(execute).toHaveBeenCalledTimes(4);
    expect(most).toBe(1);
    expect(existsSync(join(cache, CACHE_LOCK_NAME))).toBe(false);
  });

  /**
   * Another Soldeck process's id. Never this process's own: a lock in its own id is taken over at once
   * (an earlier process's), and a fixed number can be this test's id on a fresh CI runner.
   */
  const OTHER_PID = process.pid === 4242 ? 4243 : 4242;

  /** A lock folder as another Soldeck process leaves it. */
  async function lockOf(cache: string, owner: Record<string, unknown>) {
    const lock = join(cache, CACHE_LOCK_NAME);
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, 'owner.json'), JSON.stringify({ instance: 'another-worker', ...owner }));
    return lock;
  }

  it('waits for a lock another Soldeck process holds and renews, and takes over one whose process has ended', async () => {
    const cache = join(scratch, 'cache');
    const lock = await lockOf(cache, { pid: OTHER_PID, at: Date.now() });
    let alive = true;
    let ran = false;
    const work = withProviderCache(cache, async () => { ran = true; }, { isProcessAlive: () => alive, pollMs: 5, notice: () => {} });
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(ran).toBe(false);
    alive = false; // The other process ended without removing its lock (a crash, a forced stop).
    await work;
    expect(ran).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it('takes over at once a lock left in this process\'s own process id (a crashed worker whose id came back)', async () => {
    const cache = join(scratch, 'cache');
    await lockOf(cache, { pid: process.pid, at: Date.now() });
    const started = Date.now();
    await withProviderCache(cache, async () => {}, { pollMs: 5 });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('takes over a lock its live-looking process no longer renews (a reused process id)', async () => {
    const cache = join(scratch, 'cache');
    // The process id belongs to a live process (the test's parent), but nobody renewed the lock for a minute.
    await lockOf(cache, { pid: process.ppid, at: Date.now() - CACHE_LOCK_STALE_MS - 1_000 });
    const started = Date.now();
    await withProviderCache(cache, async () => {}, { pollMs: 5 });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('takes over a lock left by an older Soldeck (no instance in it) once it is a minute old', async () => {
    const cache = join(scratch, 'cache');
    const lock = join(cache, CACHE_LOCK_NAME);
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.ppid, at: Date.now() - CACHE_LOCK_STALE_MS - 1_000 }));
    const started = Date.now();
    await withProviderCache(cache, async () => {}, { pollMs: 5 });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('renews its own lock while it works, so a long init keeps it, and removes only its own lock', async () => {
    const cache = join(scratch, 'cache');
    const seen: number[] = [];
    await withProviderCache(cache, async () => {
      for (let index = 0; index < 4; index++) {
        await new Promise(resolve => setTimeout(resolve, 30));
        seen.push(JSON.parse(await readFile(join(cache, CACHE_LOCK_NAME, 'owner.json'), 'utf8')).at);
      }
    }, { heartbeatMs: 10 });
    expect(new Set(seen).size).toBeGreaterThan(1);
    expect(existsSync(join(cache, CACHE_LOCK_NAME))).toBe(false);

    // Taken over meanwhile (this process stalled past the lease): the other process's lock stays.
    await withProviderCache(cache, async () => {
      await rm(join(cache, CACHE_LOCK_NAME), { recursive: true });
      await lockOf(cache, { pid: process.ppid, at: Date.now() });
    });
    expect(existsSync(join(cache, CACHE_LOCK_NAME))).toBe(true);
  });

  it('says once, after a few seconds, what it waits for', async () => {
    const cache = join(scratch, 'cache');
    // Renewed by its holder all along (its time stays ahead of this waiter's clock), so never stale.
    const lock = await lockOf(cache, { pid: OTHER_PID, at: Date.now() + 3_600_000 });
    let clock = Date.now();
    const notices: string[] = [];
    const work = withProviderCache(cache, async () => {}, {
      isProcessAlive: () => true, pollMs: 5, notice: line => notices.push(line),
      now: () => { clock += 1_000; return clock; },
    });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(`process ${OTHER_PID}`);
    expect(notices[0]).toContain(lock);
    await rm(lock, { recursive: true });
    await work;
    expect(notices).toHaveLength(1);
  });

  it('lets only one of two waiters take over a stale lock', async () => {
    const cache = join(scratch, 'cache');
    const lock = await lockOf(cache, { pid: OTHER_PID, at: Date.now() - CACHE_LOCK_STALE_MS - 1_000 });
    const dead = { isProcessAlive: () => false };
    // Another waiter is taking it over right now: this one leaves the lock alone.
    await mkdir(join(cache, CACHE_TAKEOVER_NAME));
    expect(await takeOverStaleLock(cache, lock, dead)).toBe(false);
    expect(existsSync(lock)).toBe(true);
    await rm(join(cache, CACHE_TAKEOVER_NAME), { recursive: true });
    // That waiter has removed the stale lock and made its own: a waiter that judged the old one
    // stale finds the new one fresh and leaves it.
    await rm(lock, { recursive: true });
    await lockOf(cache, { pid: process.ppid, at: Date.now() });
    expect(await takeOverStaleLock(cache, lock, {})).toBe(true);
    expect(existsSync(lock)).toBe(true);
    // A stale one is removed, and the take-over folder with it.
    await writeFile(join(lock, 'owner.json'), JSON.stringify({ instance: 'x', pid: OTHER_PID, at: 0 }));
    expect(await takeOverStaleLock(cache, lock, dead)).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(join(cache, CACHE_TAKEOVER_NAME))).toBe(false);
  });

  it('stops waiting for the lock when the change is cancelled', async () => {
    const cache = join(scratch, 'cache');
    await lockOf(cache, { pid: process.ppid, at: Date.now() });
    const controller = new AbortController();
    const { execute } = standIn();
    const started = session(scratch, execute, cache, controller.signal);
    setTimeout(() => controller.abort(), 50);
    await expect(started).rejects.toThrow('OpenTofu init was stopped before it finished.');
    expect(execute).not.toHaveBeenCalled();
  });

  it('stops waiting at once for an init of this process in front of it', async () => {
    const cache = join(scratch, 'cache');
    let finish!: () => void;
    let entered!: () => void;
    const holding = new Promise<void>(resolve => { entered = resolve; });
    const first = withProviderCache(cache, () => new Promise<void>(resolve => { finish = resolve; entered(); }));
    // Wait until the first init holds the cache (taking the lock can be slow on a busy machine).
    await holding;
    const controller = new AbortController();
    const { execute } = standIn();
    const second = session(scratch, execute, cache, controller.signal);
    setTimeout(() => controller.abort(), 30);
    await expect(second).rejects.toThrow('OpenTofu init was stopped before it finished.');
    expect(execute).not.toHaveBeenCalled();
    finish();
    await first;
    // The queue goes on: a later init runs.
    await withProviderCache(cache, async () => {});
  });

  it('removes a damaged cached provider after a failed init and runs init once more', async () => {
    const { cache, entry, lock } = await cacheWithProvider();
    await writeFile(join(scratch, '.terraform.lock.hcl'), lock);
    await writeFile(join(entry, 'terraform-provider-google'), 'cut off');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // What OpenTofu 1.13.9 does (measured): it refuses a cached provider that matches no hash, and repairs nothing.
    const { execute } = standIn(async () => {
      if (existsSync(entry)) {
        throw new Error('Error while installing hashicorp/google v7.21.0: existing cached package does not match the content of the downloaded package');
      }
    });
    await session(scratch, execute, cache);
    expect(execute.mock.calls.map(([args]) => args[0])).toEqual(['init', 'init']);
    expect(existsSync(entry)).toBe(false);
    warn.mockRestore();
  });

  it('does not run init again when the cache is sound: the first error stands', async () => {
    const { cache, entry, lock } = await cacheWithProvider();
    await writeFile(join(scratch, '.terraform.lock.hcl'), lock);
    const { execute } = standIn(async () => { throw new Error('Error: the records bucket refused access'); });
    await expect(session(scratch, execute, cache)).rejects.toThrow('the records bucket refused access');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(existsSync(entry)).toBe(true);
  });
});

describe('the lock file a saved plan was made with', () => {
  it('is read from the plan file, deflated or stored', () => {
    expect(lockFileOfPlan(planWithLock())?.toString()).toBe(planTimeLock);
    expect(lockFileOfPlan(planWithLock(planTimeLock, 0))?.toString()).toBe(planTimeLock);
  });

  it('is null for something that is not such a plan', () => {
    expect(lockFileOfPlan(Buffer.from('binary plan'))).toBeNull();
    expect(lockFileOfPlan(zipOf({ tfplan: 'plan' }))).toBeNull();
    expect(lockFileOfPlan(planWithLock().subarray(0, 40))).toBeNull();
  });
});

describe('plans and applies of an Environment change', () => {
  const environment: OpenTofuEnvironment = {
    organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
    changeId: 'change-1', resourceId: 'api',
  };
  const resources: PlannedResource[] = [{ id: 'api', resourceType: 'service', spec: {
    name: 'public-api', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 5,
    ingress: 'public', computeDriver: 'cloud_run',
  } }];
  const committedLock = () => readFile(join(root, 'infra', 'opentofu', 'serverless-core', '.terraform.lock.hcl'));

  async function planned(planBytes: Buffer | string = 'binary plan') {
    const store = new InMemoryStructuralArtifactStore();
    const inits: { args: readonly string[]; lock: Buffer | null }[] = [];
    const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
      if (args[0] === 'init') inits.push({ args, lock: await readFile(join(cwd, '.terraform.lock.hcl')).catch(() => null) });
      if (args[0] === 'plan') {
        await writeFile(join(cwd, 'approved.tfplan'), planBytes);
        return JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 0, remove: 0 } });
      }
      if (args[0] === 'show') {
        return JSON.stringify({ format_version: '1.2', planned_values: { root_module: { resources: [] } }, resource_changes: [] });
      }
      return '';
    });
    const adapter = new GcpOpenTofuStructuralAdapter({
      stateBucket: 'state', artifactStore: store, workDirectory: join(scratch, 'runs'), execute, accessToken: async () => 'token',
      reconcileRuntimeIam: async () => {},
    });
    const { planRef } = await adapter.planEnvironment(environment, resources);
    return { adapter, store, planRef, inits, prefix: structuralPlanKey(environment, planRef) };
  }

  it('plans with the committed lock file, read-only, and saves it in the plan bundle', async () => {
    const { inits, store, prefix } = await planned();
    expect(inits.length).toBeGreaterThan(0);
    for (const init of inits) {
      expect(init.args).toContain('-lockfile=readonly');
      expect(init.lock).toEqual(await committedLock());
    }
    const manifest = JSON.parse((await readArtifact(store, prefix + '/manifest.json'))!.bytes.toString());
    expect(Object.keys(manifest.files)).toContain('.terraform.lock.hcl');
    expect((await readArtifact(store, prefix + '/.terraform.lock.hcl'))!.bytes).toEqual(await committedLock());
  });

  it('applies a plan saved before bundles carried the lock file, with the committed one, read-only', async () => {
    const { adapter, store, planRef, prefix, inits } = await planned();
    // A bundle as an older Soldeck may have saved it: no lock file in the manifest.
    const manifestKey = prefix + '/manifest.json';
    const manifest = (await readArtifact(store, manifestKey))!;
    const value = JSON.parse(manifest.bytes.toString());
    delete value.files['.terraform.lock.hcl'];
    await store.put(manifestKey, artifactJson(value), manifest.generation);
    expect(artifactDigest(artifactJson(value))).not.toBe(artifactDigest(manifest.bytes));
    inits.length = 0;

    await adapter.applyEnvironment(environment, planRef);
    expect(inits.length).toBeGreaterThan(0);
    for (const init of inits) {
      expect(init.args).toContain('-lockfile=readonly');
      expect(init.lock).toEqual(await committedLock());
    }
  });

  /** Removes the lock file from a saved bundle, as an older Soldeck saved it. */
  async function withoutBundleLock(store: InMemoryStructuralArtifactStore, prefix: string) {
    const manifestKey = prefix + '/manifest.json';
    const manifest = (await readArtifact(store, manifestKey))!;
    const value = JSON.parse(manifest.bytes.toString());
    delete value.files['.terraform.lock.hcl'];
    await store.put(manifestKey, artifactJson(value), manifest.generation);
  }

  it('applies a saved plan with exactly the lock file inside it, not the bundle lock or the committed one', async () => {
    // OpenTofu 1.13.9 refuses a saved plan in a folder whose lock has more or fewer hashes
    // ("Inconsistent dependency lock file"), so only the plan's own lock is safe.
    const { adapter, planRef, inits } = await planned(planWithLock());
    inits.length = 0;
    await adapter.applyEnvironment(environment, planRef);
    expect(inits.length).toBeGreaterThan(0);
    for (const init of inits) {
      expect(init.args).toContain('-lockfile=readonly');
      expect(init.lock?.toString()).toBe(planTimeLock);
    }
  });

  it('applies a bundle saved by an older Soldeck, without a lock file of its own, with the lock file of its plan', async () => {
    const { adapter, store, planRef, prefix, inits } = await planned(planWithLock());
    await withoutBundleLock(store, prefix);
    inits.length = 0;
    await adapter.applyEnvironment(environment, planRef);
    for (const init of inits) expect(init.lock?.toString()).toBe(planTimeLock);
  });

  it('refuses to plan with a module that has no lock file', async () => {
    const module = join(scratch, 'module');
    await mkdir(module);
    for (const file of ['versions.tf', 'variables.tf', 'main.tf', 'outputs.tf']) {
      await writeFile(join(module, file), await readFile(join(root, 'infra', 'opentofu', 'serverless-core', file)));
    }
    const execute = vi.fn(async () => '');
    const adapter = new GcpOpenTofuStructuralAdapter({
      stateBucket: 'state', artifactStore: new InMemoryStructuralArtifactStore(), workDirectory: join(scratch, 'runs'), execute,
      accessToken: async () => 'token', moduleDirectory: module,
    });
    await expect(adapter.planEnvironment(environment, resources)).rejects.toThrow('has no provider lock file');
    expect(execute).not.toHaveBeenCalled();
  });
});
