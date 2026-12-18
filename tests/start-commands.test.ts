import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { samePath } from '../scripts/soldeck/checks';
import { buildCommand, startCommands } from '../scripts/soldeck/start-commands';
import { startStoppedDatabase, type StoppedDatabaseSteps } from '../scripts/soldeck/local-tools';

const rootDir = join(__dirname, '..');
const script = (app: string, name: string) =>
  (JSON.parse(readFileSync(join(rootDir, 'apps', app, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts[name];

describe('pnpm start commands', () => {
  const [web, worker] = startCommands(rootDir, 3014);

  test('web runs the production server, the same command as apps/web `start`, on the chosen port', () => {
    // "node ../../scripts/soldeck/next-dev.mjs start --hostname 127.0.0.1"
    const [, wrapper, ...rest] = script('web', 'start').split(' ');
    expect(rest[0]).toBe('start');
    expect(web.cwd).toBe(join(rootDir, 'apps', 'web'));
    expect(web.args).toContain(join(web.cwd, wrapper));
    expect(web.args.slice(-rest.length - 2)).toEqual([...rest, '--port', '3014']);
    expect(web.args).not.toContain('dev');
  });

  test('`pnpm dev` stays the development server, through the same wrapper and on 127.0.0.1', () => {
    expect(script('web', 'dev')).toBe('node ../../scripts/soldeck/next-dev.mjs dev --hostname 127.0.0.1');
  });

  test('the build is apps/web `build` without the type check, with the parent guard', () => {
    // "node ../../scripts/soldeck/next-dev.mjs build"
    const [, wrapper, ...rest] = script('web', 'build').split(' ');
    const build = buildCommand(rootDir);
    expect(build.cwd).toBe(join(rootDir, 'apps', 'web'));
    expect(build.args.slice(-rest.length - 1)).toEqual([join(build.cwd, wrapper), ...rest]);
    expect(build.env).toEqual({ SOLDECK_BUILD_SKIP_TYPE_CHECK: '1' });
    expect(build.args[build.args.indexOf('--import') + 1]).toMatch(/^file:\/\/.*\/scripts\/soldeck\/parent-guard\.mjs$/);
  });

  test('worker runs the same entry point and env file as `pnpm worker`', () => {
    // "tsx --env-file-if-exists=../../.env src/main.ts"
    const [runner, ...rest] = script('worker', 'start').split(' ');
    expect(runner).toBe('tsx');
    expect(worker.cwd).toBe(join(rootDir, 'apps', 'worker'));
    for (const arg of rest) expect(worker.args).toContain(arg);
    expect(worker.args.join(' ')).toContain('--import tsx src/main.ts');
  });

  test('the parent guard is preloaded as a file: URL (a bare C:\\ path is rejected by --import on Windows)', () => {
    for (const command of [web, worker]) {
      const index = command.args.indexOf('--import');
      expect(command.args[index + 1]).toMatch(/^file:\/\/.*\/scripts\/soldeck\/parent-guard\.mjs$/);
    }
  });
});

describe('samePath (Compose working_dir vs this checkout)', () => {
  test('Windows paths compare case-insensitively and ignore a trailing separator', () => {
    expect(samePath('C:\\WORK\\soldeck\\', 'c:\\work\\soldeck', 'win32')).toBe(true);
    expect(samePath('C:\\work\\soldeck', 'C:\\work\\soldeck-2', 'win32')).toBe(false);
  });
  test('POSIX paths compare exactly', () => {
    expect(samePath('/home/me/soldeck/', '/home/me/soldeck', 'linux')).toBe(true);
    expect(samePath('/home/me/Soldeck', '/home/me/soldeck', 'linux')).toBe(false);
  });
});

describe('pnpm start with the database container stopped (after a restart of the computer)', () => {
  const address = '127.0.0.1:5439';
  const run = async (overrides: Partial<StoppedDatabaseSteps>) => {
    const calls: string[] = [];
    const printed: string[] = [];
    const answer = await startStoppedDatabase(address, {
      dockerProblem: async () => null,
      otherFolder: async () => null,
      ownDatabaseExists: async () => true,
      composeUp: () => { calls.push('up'); return { ok: true, output: '' }; },
      ...overrides,
    }, line => printed.push(line));
    return { answer, calls, printed };
  };

  test("starts this folder's container, says so in one line, and goes on", async () => {
    const { answer, calls, printed } = await run({});
    expect(answer).toEqual({ ok: true });
    expect(calls).toEqual(['up']);
    expect(printed).toEqual(["PostgreSQL was not running on 127.0.0.1:5439: starting this folder's database container (docker compose up -d --wait)."]);
  });

  test('says when Docker is not running, and what to do, without starting anything', async () => {
    const { answer, calls } = await run({
      dockerProblem: async () => ({
        title: 'Docker', status: 'fail', detail: 'installed but the Docker daemon is not running',
        fix: ['Start Docker Desktop (Linux: `sudo systemctl start docker`), then run this command again'],
      }),
    });
    expect(calls).toEqual([]);
    expect(answer).toEqual({ ok: false, lines: [
      'PostgreSQL is not running on 127.0.0.1:5439, and Soldeck cannot start it without Docker. Docker: installed but the Docker daemon is not running.',
      'Start Docker Desktop (Linux: `sudo systemctl start docker`), then run pnpm start again',
    ] });
  });

  test("never starts another folder's container, and never creates a database that was not set up", async () => {
    const shared = await run({ otherFolder: async () => '/home/ada/soldeck' });
    expect(shared.calls).toEqual([]);
    expect(shared.answer.ok || shared.answer.lines[0]).toContain('uses the database container of /home/ada/soldeck, so it is not started from here');
    const never = await run({ ownDatabaseExists: async () => false });
    expect(never.calls).toEqual([]);
    expect(never.answer.ok || never.answer.lines[0]).toContain('Run pnpm setup:local first');
  });

  test("a container that does not start shows the end of Compose's output", async () => {
    const { answer } = await run({ composeUp: () => ({ ok: false, output: 'Container x  Starting\nError response from daemon: port is already allocated' }) });
    expect(answer).toEqual({ ok: false, lines: [
      'The database container did not start:', 'Container x  Starting', 'Error response from daemon: port is already allocated',
      'See docker compose logs postgres, then run pnpm start again.',
    ] });
  });
});
