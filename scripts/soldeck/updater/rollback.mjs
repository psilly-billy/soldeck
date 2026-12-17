// Putting the old version back after an update that did not finish: the checkout back on the commit (and branch)
// it was on, its dependencies back with `pnpm install --frozen-lockfile --offline` (the store still has them), and
// its production build moved back from .local/update/previous-next, so it starts without building. The supervisor
// then starts it as before. Also the commands for a person, for when this cannot be done.
//
// The checkout is moved back only from where the update left it: HEAD on the commit it was on (oldHead) or on the
// release (commit). Anywhere else, someone or something else moved it, and `checkout --force` would throw their
// work away: that needs a person. An update that was refused before it changed a file (nothingChanged) only gets
// its build back.
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readCheckout, restoreCheckout } from './git-release.mjs';
import { runInstall } from './install.mjs';
import { previousBuildDir, retryBusySync } from './state.mjs';

export const webBuildDir = rootDir => join(rootDir, 'apps', 'web', '.next');

/** Moves `apps/web/.next` aside before the checkout changes, so a rollback has the old build. */
export function moveBuildAside(rootDir) {
  const saved = previousBuildDir(rootDir);
  retryBusySync(() => rmSync(saved, { recursive: true, force: true }));
  if (!existsSync(webBuildDir(rootDir))) return false;
  mkdirSync(dirname(saved), { recursive: true, mode: 0o700 });
  retryBusySync(() => renameSync(webBuildDir(rootDir), saved), 10);
  return true;
}

/** Puts the build moved aside back (any newer build is removed first). False when there is none to put back. */
export function restoreBuild(rootDir) {
  const saved = previousBuildDir(rootDir);
  if (!existsSync(saved)) return false;
  retryBusySync(() => rmSync(webBuildDir(rootDir), { recursive: true, force: true }), 10);
  retryBusySync(() => renameSync(saved, webBuildDir(rootDir)), 10);
  return true;
}

/** The build moved aside is no longer needed (the update is done). */
export function forgetSavedBuild(rootDir) {
  try {
    rmSync(previousBuildDir(rootDir), { recursive: true, force: true });
  } catch {
    // Left for the next update, which removes it first.
  }
}

/**
 * The old version back, step by step. Answers `{ ok: true }` or `{ ok: false, step, detail }`; never throws.
 * `deps`: tests replace the git step or pnpm.
 */
export async function rollback({ rootDir, record, pnpm, log = () => undefined, deps = {} }) {
  if (record.nothingChanged) {
    log('Rollback: the update changed no file; only the previous build goes back.');
    putBuildBack(rootDir, log);
    return { ok: true };
  }
  if (!record.oldHead) return { ok: false, step: 'checkout', detail: 'the commit to go back to was not recorded' };
  let head;
  try {
    head = await (deps.readHead ?? (async dir => (await readCheckout(dir)).head))(rootDir);
  } catch (error) {
    return { ok: false, step: 'checkout', detail: `git could not read this folder's commit (${error.message})` };
  }
  if (head !== record.oldHead && head !== record.commit) {
    return {
      ok: false, step: 'moved',
      detail: `this folder is on commit ${String(head).slice(0, 12)}, which is neither the commit it was on before the update (${record.oldHead.slice(0, 12)}) `
        + `nor the release (${String(record.commit ?? 'unknown').slice(0, 12)}), so something else moved it. Soldeck does not move it back by itself, so nothing of that is lost`,
    };
  }
  try {
    log(`Rollback: checking out ${record.oldBranch ? `${record.oldBranch} at ` : ''}${record.oldHead.slice(0, 12)}.`);
    await (deps.restoreCheckout ?? restoreCheckout)({ rootDir, oldHead: record.oldHead, oldBranch: record.oldBranch ?? null, log });
  } catch (error) {
    return { ok: false, step: 'checkout', detail: error.message };
  }
  log('Rollback: pnpm install --frozen-lockfile --offline.');
  const install = await (deps.runInstall ?? runInstall)({ rootDir, offline: true, ...(pnpm ? { pnpm } : {}) });
  if (!install.ok) return { ok: false, step: 'install', detail: `pnpm install --offline failed: ${install.detail}` };
  putBuildBack(rootDir, log);
  return { ok: true };
}

function putBuildBack(rootDir, log) {
  try {
    if (restoreBuild(rootDir)) log('Rollback: the previous build is back.');
  } catch (error) {
    // Not fatal: the old version builds again when it starts.
    log(`Rollback: the previous build could not be put back (${error.message}); it is built again.`);
  }
}

/** The commands that bring the old version back by hand, in this folder. */
export function manualRollbackCommands(record) {
  const checkout = record.oldBranch
    ? [`git checkout --force -B ${record.oldBranch} ${record.oldHead}`]
    : [`git checkout --force --detach ${record.oldHead}`];
  return [...checkout, 'pnpm install --frozen-lockfile', 'pnpm start'];
}

/**
 * The commands for a failure after the new version upgraded the database: put the old code back, restore the backup
 * the update took once the web app and worker had stopped (its commands were worked out then), start. The update
 * always takes that backup when the database has Soldeck's schema, so these name its file. A database with no
 * Soldeck data before the update has nothing to restore: then only the new version can run on it (pnpm start).
 */
export function restoreAfterMigrationCommands(record) {
  if (!record.backupFile && record.databaseWasEmpty) return ['pnpm start'];
  const code = record.oldBranch
    ? `git checkout --force -B ${record.oldBranch} ${record.oldHead}`
    : `git checkout --force --detach ${record.oldHead}`;
  const restore = record.backupFile
    ? (record.restoreCommands?.length ? record.restoreCommands : [`Restore ${record.backupFile} as docs/backup-and-restore.md#restore-a-backup says.`])
    : ['Restore the newest backup in the backups folder from before the update, as docs/backup-and-restore.md#restore-a-backup says.'];
  return [code, 'pnpm install --frozen-lockfile', ...restore, 'pnpm start'];
}
