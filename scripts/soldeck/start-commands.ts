// The two processes `pnpm start` runs. They are the same commands as `pnpm dev` (apps/web) and `pnpm worker`
// (apps/worker), started with this Node directly instead of through pnpm and a shell: one process per job,
// no `cmd.exe`/`sh` in between, so stopping them is reliable on every OS. tests/local-tooling.test.ts keeps
// them in step with the package.json scripts.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface StartCommand {
  name: 'web' | 'worker';
  /** Working directory (as `pnpm --filter <app>` would use). */
  cwd: string;
  /** Arguments for the current Node binary (process.execPath). */
  args: string[];
}

export function startCommands(rootDir: string, port: number): StartCommand[] {
  // `--import` takes a URL; a bare Windows path (C:\...) is rejected, so convert it.
  const guard = ['--import', pathToFileURL(join(rootDir, 'scripts', 'soldeck', 'parent-guard.mjs')).href];
  return [
    {
      name: 'web',
      cwd: join(rootDir, 'apps', 'web'),
      // apps/web "dev": node ../../scripts/soldeck/next-dev.mjs dev --hostname 127.0.0.1
      args: [...guard, join(rootDir, 'scripts', 'soldeck', 'next-dev.mjs'), 'dev', '--hostname', '127.0.0.1', '--port', String(port)],
    },
    {
      name: 'worker',
      cwd: join(rootDir, 'apps', 'worker'),
      // apps/worker "start": tsx --env-file-if-exists=../../.env src/main.ts (tsx as a loader: one process, not two)
      args: [...guard, '--env-file-if-exists=../../.env', '--import', 'tsx', 'src/main.ts'],
    },
  ];
}
