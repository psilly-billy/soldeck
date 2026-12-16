// Keeping Soldeck's private folders readable and writable by this user only (private-path.ts):
// - The access-key folder (`SOLDECK_ACCESS_DIR`, or the OS user-config folder by default).
// - The checkout's `.local/` folder (build logs, tofu lock-holder notes, start stamps).
//
// On macOS/Linux `local-access-key.ts` enforces mode 700 synchronously, while Windows ignores POSIX
// mode bits and folders on non-profile drives (such as `D:\...`) inherit "Authenticated Users: Modify"
// by default. `pnpm start` and `pnpm setup:local` tighten these folders' access lists here, and
// `pnpm doctor` warns if either stays open to other local users.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckResult } from './checks';
import { accessDirectory } from '../../packages/core/src/local-access-key';
import { makePathPrivate, othersWhoCanRead, systemPrivacyCommands, windowsAccountName, type PrivacyCommands } from './private-path';

type Env = Record<string, string | undefined>;

export interface PrivateFolderTarget {
  label: string;
  path: string;
  /** Create the folder before tightening so the very first secret written into it inherits private ACLs. */
  create?: boolean;
}

export function privateFolderTargets(rootDir: string, env: Env = process.env): PrivateFolderTarget[] {
  return [
    { label: 'access key folder', path: accessDirectory(env), create: true },
    { label: '.local folder', path: join(rootDir, '.local') },
  ];
}

function fixFor(target: PrivateFolderTarget, platform: NodeJS.Platform): string[] {
  return platform === 'win32'
    ? [`Make ${target.path} accessible by you only (Properties, Security, Advanced: disable inheritance, keep only your account, SYSTEM and Administrators)`]
    : [`chmod 700 "${target.path}"`];
}

/**
 * Makes one folder accessible by this user only. `missing` when it does not exist yet (unless `create`
 * is set), `private` when it already was, `made_private` when its permissions were tightened now.
 */
export async function ensurePrivateDirectory(
  path: string,
  commands: PrivacyCommands = systemPrivacyCommands(),
  options: { create?: boolean } = {},
): Promise<'missing' | 'private' | 'made_private'> {
  if (!existsSync(path)) {
    if (!options.create) return 'missing';
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  if (!(await othersWhoCanRead(path, commands)).length) return 'private';
  await makePathPrivate(path, { directory: true }, commands);
  return 'made_private';
}

/**
 * For `pnpm start` and `pnpm setup:local`: creates the access-key folder if missing so the very first
 * access key is never written into an open folder on Windows, then tightens it and `.local/` (when present).
 * Never throws: a folder that stays open becomes a warning with a fix (`pnpm doctor` keeps warning).
 */
export async function securePrivateFolders(
  rootDir: string,
  env: Env = process.env,
  commands: PrivacyCommands = systemPrivacyCommands(),
): Promise<CheckResult & { changed: boolean }> {
  const title = 'Private folders';
  const made: string[] = [];
  const kept: string[] = [];
  const warnings: string[] = [];
  const fix: string[] = [];

  for (const target of privateFolderTargets(rootDir, env)) {
    try {
      const outcome = await ensurePrivateDirectory(target.path, commands, { create: target.create });
      if (outcome === 'made_private') made.push(target.label);
      else if (outcome === 'private') kept.push(target.label);
    } catch (error) {
      warnings.push(`${target.label} (${target.path}) could not be made private (${(error as Error).message})`);
      fix.push(...fixFor(target, commands.platform));
    }
  }

  const changed = made.length > 0;
  if (warnings.length) {
    return {
      title, status: 'warn', changed,
      detail: [...warnings, ...(made.length ? [`${made.join(' and ')} made accessible by you only`] : [])].join('; '),
      fix,
    };
  }
  if (!made.length && !kept.length) return { title, status: 'skip', detail: 'no private folders created yet', changed: false };
  if (changed) return { title, status: 'pass', detail: `${made.join(' and ')} made accessible by you only`, changed };
  return { title, status: 'pass', detail: `${kept.join(' and ')} accessible by you only`, changed };
}

/** `pnpm doctor`: warns when other local users can read or modify the access-key folder or `.local/`. Read-only. */
export async function checkPrivateFolders(
  rootDir: string,
  env: Env = process.env,
  commands: PrivacyCommands = systemPrivacyCommands(),
): Promise<CheckResult> {
  const title = 'Private folders';
  const present = privateFolderTargets(rootDir, env).filter(target => existsSync(target.path));
  if (!present.length) return { title, status: 'pass', detail: 'not created yet' };

  const problems: string[] = [];
  const fix: string[] = [];
  for (const target of present) {
    let others: string[];
    try {
      others = await othersWhoCanRead(target.path, commands);
    } catch (error) {
      problems.push(`could not tell who can access ${target.label} (${target.path}: ${(error as Error).message})`);
      fix.push(...fixFor(target, commands.platform));
      continue;
    }
    if (!others.length) continue;
    const names = others.map(who => (commands.platform === 'win32' ? windowsAccountName(who) : who)).join(', ');
    problems.push(`other users of this computer can access ${target.label} (${target.path}: ${names})`);
    fix.push(...fixFor(target, commands.platform));
  }

  if (!problems.length) return { title, status: 'pass', detail: `${present.map(t => t.label).join(' and ')} accessible by you only` };
  return {
    title, status: 'warn',
    detail: problems.join('; '),
    fix: ['pnpm start or pnpm setup:local makes these folders accessible by you only', ...fix],
  };
}
