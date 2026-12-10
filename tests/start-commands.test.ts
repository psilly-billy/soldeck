import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { samePath } from '../scripts/soldeck/checks';
import { buildCommand, startCommands } from '../scripts/soldeck/start-commands';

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
