// The env files hold the bundled database's password (SOLDECK_DB_PASSWORD) and sometimes DATABASE_URL with a
// password in it, so they are kept readable by this user only, the same way as the backups folder
// (private-path.ts): `pnpm setup:local` makes them private when it creates or changes .env, `pnpm start` makes
// existing ones private (an install from before this rule), and `pnpm doctor` warns when others can read one.
// The files: the root .env, and the web app's own local env files when there are any (apps/web/.env.local, and
// .env.production.local and .env.development.local, which `pnpm start` and `pnpm dev` read). Soldeck never writes
// those, but the web app reads them before .env, so they can hold the same password (DATABASE_URL).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckResult } from './checks';
import { makePathPrivate, othersWhoCanRead, systemPrivacyCommands, windowsAccountName, type PrivacyCommands } from './private-path';

export const ENV_FILE = '.env';
/** The web app's own env file, read before the root .env. */
export const WEB_ENV_LOCAL_FILE = 'apps/web/.env.local';
/**
 * Every env file kept private, relative to the Soldeck folder. The web app's `.local` files are the ones meant for
 * secrets (the others are meant to be shared); `next start` also reads .env.production.local, `pnpm dev`
 * .env.development.local (scripts/soldeck/next-dev.mjs, env.mjs).
 */
export const PRIVATE_ENV_FILES = [ENV_FILE, WEB_ENV_LOCAL_FILE, 'apps/web/.env.production.local', 'apps/web/.env.development.local'] as const;

/** An env file stays readable by others: the reason (no secrets) and what to do. */
export class EnvFileNotPrivate extends Error {
  constructor(message: string, readonly fix: string[]) {
    super(message);
    this.name = 'EnvFileNotPrivate';
  }
}

function fixFor(name: string, file: string, platform: NodeJS.Platform): string[] {
  return platform === 'win32'
    ? [`Make ${name} readable by you only (Properties, Security, Advanced: disable inheritance, keep only your account, SYSTEM and Administrators), or move the Soldeck folder into your user folder`]
    : [`chmod 600 "${file}"`];
}

/**
 * Makes one env file (default the root .env) readable by this user only. `missing` when there is none,
 * `private` when it already was, `made_private` when it was changed now. Throws EnvFileNotPrivate when it stays
 * open to others or that cannot be told.
 */
export async function ensurePrivateEnvFile(rootDir: string, commands: PrivacyCommands = systemPrivacyCommands(), name: string = ENV_FILE): Promise<'missing' | 'private' | 'made_private'> {
  const file = join(rootDir, name);
  if (!existsSync(file)) return 'missing';
  try {
    if (!(await othersWhoCanRead(file, commands)).length) return 'private';
    await makePathPrivate(file, { directory: false }, commands);
    return 'made_private';
  } catch (error) {
    throw new EnvFileNotPrivate(`${name} (it holds the database password) is readable by other users of this computer and Soldeck could not make it private (${(error as Error).message})`,
      fixFor(name, file, commands.platform));
  }
}

/**
 * For `pnpm setup:local` and `pnpm start`: makes the env files private and says how that went. Never throws: a
 * file that stays open is a warning with the fix (Soldeck still runs; `pnpm doctor` keeps warning).
 */
export async function secureEnvFile(rootDir: string, commands?: PrivacyCommands): Promise<CheckResult & { changed: boolean }> {
  const title = '.env privacy';
  const made: string[] = [];
  const kept: string[] = [];
  const warnings: EnvFileNotPrivate[] = [];
  for (const name of PRIVATE_ENV_FILES) {
    try {
      const outcome = await ensurePrivateEnvFile(rootDir, commands, name);
      if (outcome === 'made_private') made.push(name);
      else if (outcome === 'private') kept.push(name);
    } catch (error) {
      if (!(error instanceof EnvFileNotPrivate)) throw error;
      warnings.push(error);
    }
  }
  const changed = made.length > 0;
  if (warnings.length) {
    return {
      title, status: 'warn', changed,
      detail: [...warnings.map(w => w.message), ...(made.length ? [`${made.join(' and ')} made readable by you only`] : [])].join('; '),
      fix: warnings.flatMap(w => w.fix),
    };
  }
  if (!made.length && !kept.length) return { title, status: 'skip', detail: 'no .env in this folder', changed: false };
  if (changed) return { title, status: 'pass', detail: `${made.join(' and ')} made readable by you only (it holds the database password)`, changed };
  return { title, status: 'pass', detail: `${kept.join(' and ')} readable by you only`, changed };
}

/** pnpm doctor: warns when others can read an env file. Read-only. */
export async function checkEnvFilePrivacy(rootDir: string, commands: PrivacyCommands = systemPrivacyCommands()): Promise<CheckResult> {
  const title = '.env privacy';
  const present = PRIVATE_ENV_FILES.filter(name => existsSync(join(rootDir, name)));
  if (!present.length) return { title, status: 'pass', detail: 'no .env in this folder' };
  const problems: string[] = [];
  const fix: string[] = [];
  for (const name of present) {
    const file = join(rootDir, name);
    let others: string[];
    try {
      others = await othersWhoCanRead(file, commands);
    } catch (error) {
      problems.push(`could not tell who can read ${name} (${(error as Error).message})`);
      fix.push(...fixFor(name, file, commands.platform));
      continue;
    }
    if (!others.length) continue;
    problems.push(`${name} holds the database password and other users of this computer can read it (${others.map(who => (commands.platform === 'win32' ? windowsAccountName(who) : who)).join(', ')})`);
    fix.push(...fixFor(name, file, commands.platform));
  }
  if (!problems.length) return { title, status: 'pass', detail: `${present.join(' and ')} readable by you only` };
  return { title, status: 'warn', detail: problems.join('; '), fix: ['pnpm start or pnpm setup:local makes it readable by you only', ...fix] };
}
