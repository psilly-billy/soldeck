/**
 * How the worker starts OpenTofu, with real processes (no stand-in for `node:child_process`):
 * one start site, the environment the started program really gets, and stopping it together with
 * everything it started. `SOLDECK_TOFU_BIN` points at the Node program here, so no OpenTofu is needed.
 */
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOFU_BINARY_SCRIPT_REFUSAL } from '../packages/core/src/tofu-binary';
import {
  copyPrivateFile, createPrivateWorkFolder, executeTofu, removeWorkFolder, writePrivateFile,
} from '../apps/worker/src/tofu-command';
import { checkTofu, startTofuDirectly } from '../scripts/soldeck/checks';

const workerSource = fileURLToPath(new URL('../apps/worker/src/', import.meta.url));
/** The Google Cloud code the worker runs, shared with the web app (packages/gcp). */
const gcpSource = fileURLToPath(new URL('../packages/gcp/src/', import.meta.url));
let folder: string;
const leftovers: number[] = [];

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'soldeck-process-test-'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const pid of leftovers.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // Already gone.
    }
  }
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('where the worker starts a program', () => {
  it('starts OpenTofu in one place only', async () => {
    const files = (await Promise.all([workerSource, gcpSource].map(async root =>
      (await readdir(root, { recursive: true })).filter(file => /\.[cm]?tsx?$/.test(file)).map(file => ({ root, file })))))
      .flat();
    expect(files.length).toBeGreaterThan(20);
    const sources = new Map(await Promise.all(files.map(async ({ root, file }) =>
      [file.replaceAll('\\', '/'), await readFile(join(root, file), 'utf8')] as const)));
    expect(sources.size, 'a file name in both folders').toBe(files.length);

    // Only four files can start a program at all. The sign-in file starts gcloud, process-tree.ts
    // taskkill or PowerShell to stop a program, and tofu-lock-holder.ts reads the boot ID (`sysctl` on
    // macOS, `reg query` on Windows); none of them starts OpenTofu.
    const starters = [...sources].filter(([, source]) => /child_process/.test(source)).map(([file]) => file).sort();
    expect(starters).toEqual(['gcloud-sign-in.ts', 'process-tree.ts', 'tofu-command.ts', 'tofu-lock-holder.ts']);
    const bootId = sources.get('tofu-lock-holder.ts')!;
    expect([...bootId.matchAll(/(?<![\w.])execFileSync\('(\w+)'/g)].map(match => match[1])).toEqual(['sysctl', 'reg']);
    for (const other of ['spawn', 'spawnSync', 'exec', 'execFile', 'execSync', 'fork']) {
      expect([...bootId.matchAll(new RegExp(`(?<![\\w.])${other}\\(`, 'g'))], other).toHaveLength(0);
    }
    expect([...bootId.matchAll(/(?<![\w.])execFileSync\(/g)]).toHaveLength(2);
    expect(sources.get('gcloud-sign-in.ts')).not.toMatch(/tofu/i);
    expect(sources.get('process-tree.ts')).not.toMatch(/tofu/i);
    const stopper = sources.get('process-tree.ts')!;
    expect([...stopper.matchAll(/(?<![\w.])spawnSync\(/g)]).toHaveLength(1);
    // The only option it may add is the environment (PowerShell's own modules, windows-powershell.ts).
    expect(stopper).toMatch(/spawnSync\(file, args, \{ stdio: 'ignore', windowsHide: true, timeout: timeoutMs, \.\.\.\(env \? \{ env \} : \{\}\) \}\)/);
    for (const other of ['spawn', 'exec', 'execFile', 'execSync', 'execFileSync', 'fork']) {
      expect([...stopper.matchAll(new RegExp(`(?<![\\w.])${other}\\(`, 'g'))], other).toHaveLength(0);
    }

    // In tofu-command.ts: one `execFile` call (inside `executeTofu`), and nothing else.
    const command = sources.get('tofu-command.ts')!;
    const calls = (name: string) => [...command.matchAll(new RegExp(`(?<![\\w.])${name}\\(`, 'g'))].length;
    expect(calls('execFile')).toBe(1);
    for (const other of ['spawnSync', 'spawn', 'exec', 'execSync', 'execFileSync', 'fork']) expect(calls(other), other).toBe(0);
    const start = command.indexOf('export function executeTofu(');
    const end = command.indexOf('\nexport ', start + 1);
    expect(start).toBeGreaterThan(0);
    expect(command.indexOf('execFile(binary.file')).toBeGreaterThan(start);
    expect(command.indexOf('execFile(binary.file')).toBeLessThan(end);
    // The environment of that one start is built there, from nothing.
    expect(command.slice(start, end)).toContain('env: tofuCommandEnvironment(options.env)');

    // Nobody else asks which program OpenTofu is, or reads the setting.
    for (const [file, source] of sources) {
      if (file === 'tofu-command.ts') continue;
      expect(source, file).not.toMatch(/resolveTofuBinary|SOLDECK_TOFU_BIN|tofu-binary/);
    }
  });
});

describe('where the worker creates working folders and files', () => {
  it('goes through the private-folder helpers in both runners: neither creates a folder or writes a file itself', async () => {
    for (const file of ['opentofu-runner.ts', 'resource-adoption-adapter.ts']) {
      const source = await readFile(join(workerSource, file), 'utf8');
      // The only thing either takes from the file system module is reading.
      expect([...source.matchAll(/fs\/promises/g)], file).toHaveLength(1);
      expect(source, file).toMatch(/import \{ readFile \} from 'node:fs\/promises';/);
      expect(source, file).not.toMatch(/from 'node:fs'|require\(|import\(/);
      expect(source, file).toMatch(/createPrivateWorkFolder\(/);
      expect(source, file).toMatch(/copyPrivateFile\(/);
      expect(source, file).toMatch(/writePrivateFile\(/);
      expect(source, file).toMatch(/removeWorkFolder\(cwd\)/);
    }
  });

  it('the other parts of the OpenTofu runner only read files: none creates a folder or writes a file', async () => {
    const parts = (await readdir(workerSource)).filter(file => /^opentofu-.+\.ts$/.test(file) && file !== 'opentofu-runner.ts');
    expect(parts.length).toBeGreaterThan(3);
    for (const file of parts) {
      const source = await readFile(join(workerSource, file), 'utf8');
      expect(source, file).not.toMatch(/from 'node:fs'|require\(|import\(/);
      for (const match of source.matchAll(/import [^;]*from 'node:fs\/promises';/g)) expect(match[0], file).toBe("import { readFile } from 'node:fs/promises';");
      expect(source, file).not.toMatch(/(?<![\w.])(writeFile|mkdir|mkdtemp|copyFile|rm|createPrivateWorkFolder|copyPrivateFile|writePrivateFile)\(/);
    }
  });

  it.skipIf(process.platform === 'win32')('creates a folder only this user can enter and files only this user can read', async () => {
    const mode = async (path: string) => (await stat(path)).mode & 0o777;
    const parent = join(folder, 'work');
    const created = await createPrivateWorkFolder(parent, 'soldeck-tofu-');
    expect(await mode(parent)).toBe(0o700);
    expect(await mode(created)).toBe(0o700);

    const plan = join(created, 'adopt.tfplan');
    await writeFile(plan, 'older', { mode: 0o644 });
    await chmod(plan, 0o644);
    await writePrivateFile(plan, 'plan');
    expect(await mode(plan)).toBe(0o600);
    expect(await readFile(plan, 'utf8')).toBe('plan');

    const source = join(folder, 'main.tf');
    await writeFile(source, 'module', { mode: 0o644 });
    await copyPrivateFile(source, join(created, 'main.tf'));
    expect(await mode(join(created, 'main.tf'))).toBe(0o600);
  });

  it('creates the folder and the files on this system too', async () => {
    const created = await createPrivateWorkFolder(join(folder, 'work'), 'soldeck-tofu-');
    expect(created.startsWith(join(folder, 'work', 'soldeck-tofu-'))).toBe(true);
    await writePrivateFile(join(created, 'vars.json'), '{}');
    await copyPrivateFile(join(created, 'vars.json'), join(created, 'copy.json'));
    expect((await readdir(created)).sort()).toEqual(['copy.json', 'vars.json']);
    await removeWorkFolder(created);
    expect(await readdir(join(folder, 'work'))).toEqual([]);
  });
});

describe('the program the worker started', () => {
  it('gets none of the worker\'s secrets in its real environment', async () => {
    vi.stubEnv('SOLDECK_TOFU_BIN', process.execPath);
    for (const [name, value] of Object.entries({
      DATABASE_URL: 'postgres://soldeck:secret@127.0.0.1:5439/soldeck', SOLDECK_GITHUB_APP_PRIVATE_KEY: 'private-key',
      NODE_OPTIONS: '--no-warnings', USER_PROJECT_OVERRIDE: 'true', GOOGLE_APPLICATION_CREDENTIALS: join(folder, 'adc.json'),
      GOOGLE_OAUTH_ACCESS_TOKEN: 'ambient-token', GCE_METADATA_HOST: '203.0.113.9', TF_CLI_CONFIG_FILE: join(folder, 'tofu.rc'),
      TF_PLUGIN_CACHE_DIR: join(folder, 'cache'), CLOUDSDK_CONFIG: join(folder, 'gcloud'),
    })) vi.stubEnv(name, value);
    await writeFile(join(folder, 'show'), 'process.stdout.write(JSON.stringify(process.env));');

    const seen = JSON.parse(await executeTofu(['show'], { cwd: folder, env: { TF_VAR_region: 'us-central1' } })) as Record<string, string>;
    const names = Object.keys(seen).map(name => name.toUpperCase());

    for (const name of ['DATABASE_URL', 'SOLDECK_GITHUB_APP_PRIVATE_KEY', 'NODE_OPTIONS', 'USER_PROJECT_OVERRIDE', 'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_OAUTH_ACCESS_TOKEN', 'GCE_METADATA_HOST', 'TF_CLI_CONFIG_FILE', 'TF_PLUGIN_CACHE_DIR', 'CLOUDSDK_CONFIG', 'SOLDECK_TOFU_BIN', 'VITEST']) {
      expect(names, name).not.toContain(name);
    }
    expect(names).toContain('PATH');
    expect(seen.TF_IN_AUTOMATION).toBe('1');
    expect(seen.TF_VAR_region).toBe('us-central1');
    // Nothing that looks like a Soldeck, Google, gcloud or database setting came along.
    expect(names.filter(name => /^(SOLDECK_|GOOGLE_|GCLOUD_|CLOUDSDK_|PG|DATABASE|GITHUB|AWS_|NODE_|NPM_|VITEST)/.test(name))).toEqual([]);
  });

  /** A program that starts another one, writes down its process id and then waits for ever. */
  const parentScript = `
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync('started.pid', String(child.pid));
setInterval(() => {}, 1000);
`;

  async function startedPid() {
    const pid = Number(await readFile(join(folder, 'started.pid'), 'utf8'));
    expect(pid).toBeGreaterThan(0);
    leftovers.push(pid);
    return pid;
  }

  it('is stopped when the time limit passes, and the failure says so', async () => {
    vi.stubEnv('SOLDECK_TOFU_BIN', process.execPath);
    await writeFile(join(folder, 'plan'), parentScript);
    const startedAt = Date.now();
    await expect(executeTofu(['plan'], { cwd: folder, env: {}, timeout: 2_500 })).rejects.toThrow('Soldeck stopped preparing the change preview after 3 seconds: it took too long. The programs it started were stopped too.');
    expect(Date.now() - startedAt).toBeLessThan(15_000);
    await startedPid();
  }, 30_000);

  it.runIf(process.platform === 'win32')('is stopped together with what it started (Windows: the provider would keep the token and lock the folder)', async () => {
    vi.stubEnv('SOLDECK_TOFU_BIN', process.execPath);
    await writeFile(join(folder, 'apply'), parentScript);
    await expect(executeTofu(['apply'], { cwd: folder, env: {}, timeout: 2_500 })).rejects.toThrow('Soldeck stopped making the change after 3 seconds: it took too long.');
    const pid = await startedPid();
    await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false);
    // The working folder can be removed at once: nothing holds it any more.
    await rm(folder, { recursive: true, force: true });
    expect(await readdir(tmpdir()).then(entries => entries.includes(folder.split(/[\\/]/).pop()!))).toBe(false);
  }, 30_000);

  it.runIf(process.platform === 'win32')('is stopped together with what it started when the run is cancelled', async () => {
    vi.stubEnv('SOLDECK_TOFU_BIN', process.execPath);
    await writeFile(join(folder, 'apply'), parentScript);
    const stop = new AbortController();
    const outcome = executeTofu(['apply'], { cwd: folder, env: {}, signal: stop.signal }).then(() => null, error => error as Error);
    await expect.poll(() => readFile(join(folder, 'started.pid'), 'utf8').catch(() => ''), { timeout: 10_000 }).not.toBe('');
    const pid = await startedPid();
    expect(alive(pid)).toBe(true);
    stop.abort();
    expect((await outcome)?.message).toBe('OpenTofu apply was stopped before it finished.');
    await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false);
  }, 30_000);
});

describe('a program that cannot be started', () => {
  it('is reported with the name of the setting, by the worker and by the start-up check alike', async () => {
    const missing = join(folder, 'missing', 'tofu');
    vi.stubEnv('SOLDECK_TOFU_BIN', missing);
    const worker = await executeTofu(['version'], { cwd: folder, env: {} }).then(() => null, error => error as Error);
    expect(worker?.message).toBe('SOLDECK_TOFU_BIN names a program that does not exist. Set it to the full path of the tofu program, or remove it to use tofu from PATH.');
    expect(worker?.message).not.toContain(folder);

    const check = await checkTofu({ SOLDECK_TOFU_BIN: missing });
    expect(check).toMatchObject({ title: 'OpenTofu', status: 'warn', detail: worker?.message });
  });

  it('is never reported as a Google problem when the file is there but is not a program', async () => {
    // A folder cannot be started. (The error code differs between systems; the sentence does not blame Google.)
    vi.stubEnv('SOLDECK_TOFU_BIN', folder);
    const worker = await executeTofu(['version'], { cwd: folder, env: {} }).then(() => null, error => error as Error);
    expect(worker?.message).toMatch(/^SOLDECK_TOFU_BIN names a program that (does not exist|could not be started \([A-Z]+\))\./);
    expect(worker?.message).not.toMatch(/Google account|APIs that are on/);
    const check = await checkTofu({ SOLDECK_TOFU_BIN: folder });
    expect(check).toMatchObject({ status: 'warn', detail: worker?.message });
  });

  it('refuses a .cmd file that exists, in the worker and in the start-up check, before starting anything', async () => {
    const script = join(folder, 'tofu.cmd');
    await writeFile(script, '@echo OpenTofu v1.10.6\r\n');
    vi.stubEnv('SOLDECK_TOFU_BIN', script);
    await expect(executeTofu(['version'], { cwd: folder, env: {} })).rejects.toThrow(TOFU_BINARY_SCRIPT_REFUSAL);
    expect(await checkTofu({ SOLDECK_TOFU_BIN: script })).toMatchObject({ status: 'warn', detail: TOFU_BINARY_SCRIPT_REFUSAL });
  });
});

describe('the start-up check', () => {
  it('starts the program directly and reports what it printed', async () => {
    const result = await startTofuDirectly(process.execPath, ['--version']);
    expect(result).toEqual({ ok: true, stdout: process.version });
  });

  it('reports the system\'s error code for a program that does not exist', async () => {
    expect(await startTofuDirectly(join(folder, 'missing', 'tofu'), ['version'])).toEqual({ ok: false, stdout: '', startError: 'ENOENT' });
  });

  it('passes for a program that answers with a version, started by the path the setting names', async () => {
    // A relative path means the same file as for the worker: relative to the repository root.
    const started: string[] = [];
    const check = await checkTofu({ SOLDECK_TOFU_BIN: ' "tools/tofu" ' }, async file => {
      started.push(file);
      return { ok: true, stdout: 'OpenTofu v1.10.6' };
    });
    expect(started).toEqual([fileURLToPath(new URL('../tools/tofu', import.meta.url))]);
    expect(check).toMatchObject({ status: 'pass' });
    expect(check.detail).toContain('(SOLDECK_TOFU_BIN)');
  });
});
