import { createRequire, syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';

/**
 * Vitest setup file: a test never starts the real `gcloud`, and never opens a browser on the
 * developer's desktop. Wired in vitest.config.ts (not in the live smoke configuration).
 *
 * A test that reached the real "Sign in with Google" route used to start
 * `gcloud auth application-default login` on the developer's computer. It opened a Google
 * sign-in tab each time, and when the test process ended, gcloud kept running and kept
 * listening on port 8085. On Windows several of them can listen on that port at once, and
 * Google's reply then goes to a stale one, so the developer's next real sign-in never finished.
 *
 * Tests that need these programs pass their own `spawn` (every module that starts one takes it).
 */

const REFUSED: Array<{ pattern: RegExp; what: string }> = [
  { pattern: /(^|[\\/"'\s])gcloud(\.cmd|\.exe|\.ps1)?(["'\s]|$)/i, what: 'the real gcloud command' },
  { pattern: /(^|[\\/"'\s])rundll32(\.exe)?(["'\s]|$)/i, what: 'a browser (rundll32)' },
  { pattern: /(^|[\\/"'\s])xdg-open(["'\s]|$)/, what: 'a browser (xdg-open)' },
  { pattern: /^open$/, what: 'a browser (open)' },
];

/** Why a test may not start this program, or null when it may. */
export function refusedCommand(file: unknown, args: unknown): string | null {
  if (typeof file !== 'string') return null;
  // `file` is the program, or the whole command line a shell runs (`exec`, `shell: true`).
  const refused = REFUSED.find(({ pattern }) => pattern.test(file.trim()));
  if (!refused) return null;
  const line = [file, ...(Array.isArray(args) ? args.filter((arg): arg is string => typeof arg === 'string') : [])].join(' ');
  return `A test tried to start ${refused.what}: ${line.slice(0, 120)}. Tests pass their own spawn instead (tests/process-guard.ts).`;
}

const PATCHED = Symbol.for('soldeck.testProcessGuard');

/** Patches `node:child_process` (CommonJS and ES module bindings). Idempotent. */
export function installProcessGuard() {
  const childProcess = createRequire(import.meta.url)('node:child_process') as Record<string | symbol, unknown>;
  if (childProcess[PATCHED]) return;
  const guard = (name: string, argsAt: number | null) => {
    const original = childProcess[name] as (...args: unknown[]) => unknown;
    const check = (args: unknown[]) => {
      const problem = refusedCommand(args[0], argsAt === null ? undefined : args[argsAt]);
      if (problem) throw new Error(problem);
    };
    const guarded = function guarded(this: unknown, ...args: unknown[]) {
      check(args);
      return original.apply(this, args);
    } as ((...args: unknown[]) => unknown) & Record<symbol, unknown>;
    // `promisify(execFile)` resolves to { stdout, stderr } through Node's own promisified form: keep it, guarded.
    const custom = (original as unknown as Record<symbol, unknown>)[promisify.custom] as ((...args: unknown[]) => unknown) | undefined;
    if (custom) {
      guarded[promisify.custom] = function guardedPromise(this: unknown, ...args: unknown[]) {
        try {
          check(args);
        } catch (error) {
          return Promise.reject(error);
        }
        return custom.apply(this, args);
      };
    }
    childProcess[name] = guarded;
  };
  guard('spawn', 1);
  guard('spawnSync', 1);
  guard('execFile', 1);
  guard('execFileSync', 1);
  guard('exec', null);
  guard('execSync', null);
  childProcess[PATCHED] = true;
  // `import { spawn } from 'node:child_process'` sees the guarded functions too.
  syncBuiltinESMExports();
}

installProcessGuard();
