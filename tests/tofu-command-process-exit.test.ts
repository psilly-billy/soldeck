/**
 * `executeTofu` settles only once the OpenTofu process itself has ended, and the lock Soldeck holds
 * for the command (tofu-state-lock.ts) is removed only then:
 * - after a stop, when the program takes a while to end (on macOS and Linux OpenTofu gets SIGTERM
 *   and up to ten seconds, and may write the records in that time);
 * - after Node reports an 'error' of the child, which it also does for a kill the system refused:
 *   the program is still running then.
 *
 * A stand-in program (node) plays OpenTofu; stopping it is left to the test (`stopProcessTree` is
 * replaced), so the test decides when it ends.
 */
import type { ChildProcess } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import { executeTofu, initTofuSession } from '../apps/worker/src/tofu-command';
import { forgetUnreleasedStateLocks } from '../packages/gcp/src/tofu-state-lock';

vi.mock('../packages/gcp/src/process-tree', async importOriginal => ({
  ...await importOriginal<typeof import('../packages/gcp/src/process-tree')>(),
  stopProcessTree: vi.fn(),
}));

const childProcess = createRequire(import.meta.url)('node:child_process') as typeof import('node:child_process');
const originalExecFile = childProcess.execFile;
const children: ChildProcess[] = [];
const KEY = 'example/prefix/default.tflock';

afterEach(() => {
  (childProcess as { execFile: unknown }).execFile = originalExecFile;
  syncBuiltinESMExports();
  for (const child of children.splice(0)) child.kill();
  forgetUnreleasedStateLocks();
  vi.unstubAllEnvs();
});

/** Runs `script` with node in place of every OpenTofu command, keeping everything else as Soldeck passes it. */
function standIn(script: string) {
  vi.stubEnv('SOLDECK_TOFU_BIN', process.execPath);
  (childProcess as { execFile: unknown }).execFile = function standInExecFile(this: unknown, ...args: unknown[]) {
    args[1] = ['-e', script];
    const child = (originalExecFile as (...a: unknown[]) => ChildProcess).apply(this, args);
    children.push(child);
    return child;
  };
  syncBuiltinESMExports();
}

async function lockedSession(signal?: AbortSignal) {
  const store = new InMemoryStructuralArtifactStore();
  await store.put('example/prefix/default.tfstate', Buffer.from('{}'), '0');
  const run = await initTofuSession({
    cwd: tmpdir(), bucket: 'example-records', prefix: 'example/prefix', stateLock: store, signal,
    // `init` through a stand-in that ends at once; the locking command through the real executeTofu.
    execute: (args, options) => (args[0] === 'init' ? Promise.resolve('') : executeTofu(args, options)),
    describeCredentials: async () => ({ path: null }), accessToken: async () => 'made-up-token',
  });
  return { store, run };
}

const locked = async (store: InMemoryStructuralArtifactStore) => (await store.exists(KEY)).kind === 'ok' && (await store.exists(KEY) as { value: boolean }).value;

it('a stopped command settles, and its lock goes, only when the program has ended, not when the stop was asked', async () => {
  // The program takes 1.5 seconds to end after it started, whatever happens (like OpenTofu finishing a write after SIGTERM).
  standIn('setTimeout(() => process.exit(1), 1500)');
  const stop = new AbortController();
  const { store, run } = await lockedSession(stop.signal);
  let settled = false;
  const apply = run(['apply', '-lock-timeout=0s', 'p']).then(() => 'resolved', error => (error as Error).message).finally(() => { settled = true; });
  await vi.waitFor(() => expect(children).toHaveLength(1));
  const child = children[0]!;
  await vi.waitFor(async () => expect(await locked(store)).toBe(true));
  stop.abort();
  await new Promise(resolve => setTimeout(resolve, 600));
  expect(child.exitCode).toBeNull();
  expect(settled).toBe(false);
  expect(await locked(store)).toBe(true);
  expect(await apply).toBe('OpenTofu apply was stopped before it finished.');
  expect(child.exitCode).toBe(1);
  expect(await locked(store)).toBe(false);
}, 30_000);

it('an "error" of the child (a kill the system refused) does not end the command while the program runs', async () => {
  standIn('setTimeout(() => {}, 60000)');
  const { store, run } = await lockedSession();
  let settled = false;
  const apply = run(['apply', '-lock-timeout=0s', 'p']).then(() => 'resolved', error => (error as Error).message).finally(() => { settled = true; });
  await vi.waitFor(() => expect(children).toHaveLength(1));
  const child = children[0]!;
  await vi.waitFor(async () => expect(await locked(store)).toBe(true));
  // What Node does inside child.kill() when the system refuses the kill.
  child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM', errno: -4048, syscall: 'kill' }));
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(settled).toBe(false);
  expect(await locked(store)).toBe(true);
  // The program ends after all: only now does the command settle and the lock go.
  child.kill();
  const outcome = await apply;
  expect(outcome).not.toMatch(/could not be started/);
  expect(await locked(store)).toBe(false);
}, 30_000);
