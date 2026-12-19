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
  // Soldeck can register itself in these agent tools (apps/web/src/agent/agent-tool-setup.ts): a test
  // must never change the developer's own tool settings.
  { pattern: /(^|[\\/"'\s])(claude|codex|agy)(\.cmd|\.exe|\.ps1)?(["'\s]|$)/i, what: 'an AI agent tool (Claude Code, Codex CLI or Antigravity CLI)' },
];

/** Why a test may not start this program, or null when it may. */
export function refusedCommand(file: unknown, args: unknown): string | null {
  if (typeof file !== 'string') return null;
  // `file` is the program, or the whole command line a shell runs (`exec`, `shell: true`).
  // An npm shim runs Codex as `node .../codex.js`: the script is the program then.
  const script = Array.isArray(args) && typeof args[0] === 'string' && /(^|[\\/])(claude|codex|agy)\.[cm]?js$/i.test(args[0]) ? args[0] : '';
  const refused = REFUSED.find(({ pattern }) => pattern.test(file.trim()) || (script && pattern.test(script.replace(/\.[cm]?js$/i, ''))));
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

/*
 * Tests never send a request to Google either. A test that reached Google with a made-up token
 * was refused (HTTP 401), but it still went out with the developer's network, and a test that
 * passed only because Google refused it would pass for the wrong reason. Tests use a local fake
 * server on 127.0.0.1, the in-memory stores, or a stubbed `fetch`: a test that
 * replaces `fetch` itself (`vi.stubGlobal`, `vi.spyOn`) replaces this guard too, as before.
 */

const GOOGLE_DOMAINS = ['googleapis.com', 'google.com'];

/** The host name of a URL or of `http.request` options, lower case, without port or final dot. */
function hostOf(target: unknown): string | null {
  try {
    if (typeof target === 'string' || target instanceof URL) return new URL(String(target)).hostname;
    if (target && typeof target === 'object') {
      const options = target as { url?: unknown; hostname?: unknown; host?: unknown };
      if (typeof options.url === 'string') return new URL(options.url).hostname; // a fetch Request
      if (typeof options.hostname === 'string') return options.hostname;
      if (typeof options.host === 'string') return options.host.replace(/:\d+$/, '');
    }
  } catch {
    return null;
  }
  return null;
}

/** Why a test may not send this request, or null when it may. */
export function refusedRequest(target: unknown): string | null {
  const host = hostOf(target)?.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1') return null;
  if (!GOOGLE_DOMAINS.some(domain => host === domain || host.endsWith(`.${domain}`))) return null;
  return `A test tried to send a request to Google (${host}). Tests use the local fake Cloud Storage, `
    + 'an in-memory store or a stubbed fetch instead (tests/process-guard.ts).';
}

const NETWORK_PATCHED = Symbol.for('soldeck.testNetworkGuard');

/** Patches the global `fetch` and `node:http`/`node:https` request functions. Idempotent. */
export function installNetworkGuard() {
  const fetch = globalThis.fetch as typeof globalThis.fetch & Record<symbol, unknown>;
  if (typeof fetch === 'function' && !fetch[NETWORK_PATCHED]) {
    const guardedFetch = function guardedFetch(this: unknown, ...args: Parameters<typeof globalThis.fetch>) {
      const problem = refusedRequest(args[0]);
      if (problem) throw new Error(problem);
      return fetch.apply(this, args);
    } as typeof globalThis.fetch & Record<symbol, unknown>;
    guardedFetch[NETWORK_PATCHED] = true;
    globalThis.fetch = guardedFetch;
  }
  const load = createRequire(import.meta.url);
  for (const name of ['node:http', 'node:https']) {
    const module = load(name) as Record<string | symbol, unknown>;
    if (module[NETWORK_PATCHED]) continue;
    for (const method of ['request', 'get']) {
      const original = module[method] as (...args: unknown[]) => unknown;
      module[method] = function guarded(this: unknown, ...args: unknown[]) {
        const problem = refusedRequest(args[0]);
        if (problem) throw new Error(problem);
        return original.apply(this, args);
      };
    }
    module[NETWORK_PATCHED] = true;
  }
  // `import { request } from 'node:https'` sees the guarded functions too.
  syncBuiltinESMExports();
}

installNetworkGuard();
