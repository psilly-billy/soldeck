// The processes `pnpm start` runs: the production build of the web app when it is needed (start-build.ts),
// then the web app's production server and the worker. They are the commands of apps/web "build" and "start"
// and of apps/worker "start", started with this Node directly instead of through pnpm and a shell:
// one process per job, no `cmd.exe`/`sh` in between, so stopping them is reliable on every OS.
// tests/start-commands.test.ts keeps them in step with the package.json scripts.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface StartCommand {
  name: 'build' | 'web' | 'worker';
  /** Working directory (as `pnpm --filter <app>` would use). */
  cwd: string;
  /** Arguments for the current Node binary (process.execPath). */
  args: string[];
  /** Added to the environment of this process only. */
  env?: Record<string, string>;
}

/** `--import` takes a URL; a bare Windows path (C:\...) is rejected, so convert it. */
function parentGuard(rootDir: string): string[] {
  return ['--import', pathToFileURL(join(rootDir, 'scripts', 'soldeck', 'parent-guard.mjs')).href];
}

/** The production build of the web app, as `pnpm start` makes it: without the type check (apps/web/next.config.ts). */
export function buildCommand(rootDir: string): StartCommand {
  return {
    name: 'build',
    cwd: join(rootDir, 'apps', 'web'),
    // apps/web "build": node ../../scripts/soldeck/next-dev.mjs build
    args: [...parentGuard(rootDir), join(rootDir, 'scripts', 'soldeck', 'next-dev.mjs'), 'build'],
    env: { SOLDECK_BUILD_SKIP_TYPE_CHECK: '1' },
  };
}

export function startCommands(rootDir: string, port: number): StartCommand[] {
  const guard = parentGuard(rootDir);
  return [
    {
      name: 'web',
      cwd: join(rootDir, 'apps', 'web'),
      // apps/web "start": node ../../scripts/soldeck/next-dev.mjs start --hostname 127.0.0.1
      args: [...guard, join(rootDir, 'scripts', 'soldeck', 'next-dev.mjs'), 'start', '--hostname', '127.0.0.1', '--port', String(port)],
    },
    {
      name: 'worker',
      cwd: join(rootDir, 'apps', 'worker'),
      // apps/worker "start": tsx --env-file-if-exists=../../.env src/main.ts (tsx as a loader: one process, not two)
      args: [...guard, '--env-file-if-exists=../../.env', '--import', 'tsx', 'src/main.ts'],
    },
  ];
}
