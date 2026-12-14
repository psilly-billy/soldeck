/**
 * The address the web server listens on, as scripts/soldeck/next-dev.mjs settles it: whatever arguments it is
 * given, Next.js either is not started, or reads exactly the loopback address the wrapper tells the app.
 * Checked with the argument parser Next.js itself ships, set up as `next start` sets it up.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { rootEnvValues, serverArguments } from '../scripts/soldeck/next-dev.mjs';
import { serverEnvironment } from './browser/settings';

const nextRequire = createRequire(join(__dirname, '..', 'apps', 'web', 'package.json'));
/** The part of commander this test uses. */
interface Cmd {
  exitOverride(): Cmd;
  command(name: string): Cmd;
  argument(spec: string): Cmd;
  option(spec: string): Cmd;
  action(handler: (directory: string | undefined, options: { hostname?: string }) => void): Cmd;
  parse(argv: string[]): Cmd;
}
const { Command } = nextRequire('next/dist/compiled/commander') as { Command: new () => Cmd };

/** The hostname and directory `next start` would use for these arguments (its options as in next/dist/bin/next). */
function nextReads(args: string[]): { hostname: string | undefined; directory: string | undefined } {
  let seen = { hostname: undefined as string | undefined, directory: undefined as string | undefined };
  const program = new Command();
  program.exitOverride();
  program.command('start').argument('[directory]')
    .option('-p, --port <port>').option('-H, --hostname <hostname>').option('--inspect [address]').option('--keepAliveTimeout <ms>')
    .option('--experimental-next-config-strip-types').option('--experimental-cpu-prof')
    .action((directory, options) => { seen = { hostname: options.hostname, directory }; });
  program.parse(['node', 'next', 'start', ...args]);
  return seen;
}

const TRIES: string[][] = [
  [], ['--port', '3000'], ['-p', '3000'], ['--hostname', '127.0.0.1'], ['--hostname=::1'], ['-H', 'localhost'], ['-Hlocalhost'], ['-H=127.0.0.1'],
  ['-H0.0.0.0'], ['-H0.0.0.0', '.', '--'], ['.', '--', '--hostname', '0.0.0.0'], ['--', '-H', '0.0.0.0'], ['--hostname=0.0.0.0'],
  ['-H', '0.0.0.0'], ['--hostname', '::'], ['-H', '127.0.0.1', '-H0.0.0.0'], ['--port', '3000', '-H192.168.1.2'], ['--hostname'],
  ['-p3000', '-Hlocalhost'], ['.', '-H', '::1'], ['--inspect', '-H0.0.0.0'],
];

describe('the address Next.js listens on', () => {
  test.each(TRIES.map(args => [args.join(' ') || '(nothing)', args] as const))('%s', (_name, args) => {
    const settled = serverArguments(args);
    if (settled.error !== undefined) return; // Next.js is not started.
    const read = nextReads(settled.args);
    expect(read.hostname).toBe(settled.hostname);
    expect(['127.0.0.1', '::1', 'localhost']).toContain(read.hostname);
  });

  test('the forms that name another address, or hide one behind "--", are refused', () => {
    for (const args of [['-H0.0.0.0'], ['-H0.0.0.0', '.', '--'], ['--hostname=0.0.0.0'], ['--', '-H', '0.0.0.0'], ['-H', '127.0.0.1', '-H0.0.0.0']]) {
      expect(serverArguments(args).error, args.join(' ')).toBeDefined();
    }
    expect(serverArguments(['-Hlocalhost', '-p', '3000'])).toEqual({ args: ['--hostname', 'localhost', '-p', '3000'], hostname: 'localhost' });
  });
});

describe('the repo-root .env', () => {
  test('is read, unless SOLDECK_ROOT_ENV=off, as the browser smoke test server sets it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'soldeck-root-env-'));
    try {
      writeFileSync(join(dir, '.env'), 'SOLDECK_GITHUB_APP_SLUG=from-a-developer\n');
      expect(rootEnvValues(dir, {})).toEqual({ SOLDECK_GITHUB_APP_SLUG: 'from-a-developer' });
      expect(rootEnvValues(dir, { SOLDECK_ROOT_ENV: 'off' })).toEqual({});
      const settings = { databaseUrl: 'postgres://x', accessDir: dir, gcloudDir: dir } as Parameters<typeof serverEnvironment>[0];
      expect(rootEnvValues(dir, serverEnvironment(settings, {} as NodeJS.ProcessEnv))).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
