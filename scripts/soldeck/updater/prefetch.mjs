// Downloading the packages of the new version while the app still runs, so the time Soldeck is stopped for the
// update (the progress page) is shorter: the install after the swap then finds them in pnpm's store and only links
// them into node_modules.
//
// After the release was fetched and checked (git-release.mjs prepareRelease), the few files pnpm needs to know what
// to download are read from the release commit with git (`git cat-file blob`: the bytes as committed, no filter, no
// checkout, so this folder's own files do not change) into a scratch folder, .local/update/prefetch/:
// - pnpm-lock.yaml: the exact packages and versions `pnpm fetch` downloads (it also links them into a
//   node_modules inside the scratch folder, hundreds of MB, removed afterwards);
// - package.json: its packageManager (the pnpm version) and any pnpm settings in it;
// - pnpm-workspace.yaml: the settings that change what is fetched and from where (pnpm 10 and later keep them
//   here). It also makes the scratch folder a workspace of its own: without one, pnpm would look upward, find this
//   folder's pnpm-workspace.yaml and work on the running copy instead. An empty one is written when the release has
//   none;
// - .npmrc, when the release has one (registry settings).
// Files a later release might add for pnpm (a pnpmfile, patches for patchedDependencies) are not copied: with
// those, the fetch would fail and be written to the log, and the install after the stop downloads as before.
// Then `pnpm fetch --ignore-scripts` runs there, without a shell: no install script of any package runs while the
// app is up (the install after the stop runs the ones the release allows, as a manual update does), its output appended to .local/logs/update.log. The release's
// storeDir, when it is a relative path, is meant relative to this folder, not the scratch folder, so it is passed
// as an absolute `--store-dir`: the packages land in the store the real install uses.
//
// It is only a help: a failure, a timeout or no pnpm is written to the log and the update carries on (the install
// after the swap downloads what is missing). The scratch folder is removed afterwards, whatever happened.
import { mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { runGit } from './git-release.mjs';
import { pnpmCommand, runPnpm } from './install.mjs';
import { updateDir } from './state.mjs';

/** How long the download may take before it is given up (the update then goes on without it). */
export const PREFETCH_TIMEOUT_MS = 10 * 60 * 1000;

/** The files read from the release for `pnpm fetch`; the lockfile is the one it cannot do without. */
export const PREFETCH_FILES = Object.freeze(['pnpm-lock.yaml', 'package.json', 'pnpm-workspace.yaml', '.npmrc']);

/** The scratch folder the release's lockfile and settings are put in. */
export const prefetchDir = rootDir => join(updateDir(rootDir), 'prefetch');

/**
 * The store folder a pnpm-workspace.yaml names with a top-level `storeDir:`, made absolute against `rootDir`;
 * null when it names none, or one pnpm itself expands (`~`, `${...}`): then pnpm's own choice stands.
 */
export function storeDirFrom(workspaceYaml, rootDir) {
  const match = /^storeDir:[ \t]*(.*?)[ \t]*$/m.exec(String(workspaceYaml ?? '').replace(/\r\n/g, '\n'));
  if (!match) return null;
  let value = match[1].replace(/[ \t]+#.*$/, '').trim();
  if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
  if (!value || value.startsWith('~') || value.includes('${')) return null;
  return isAbsolute(value) ? value : resolve(rootDir, value);
}

// Asynchronous: the scratch node_modules holds tens of thousands of files, and start.ts must keep answering
// (a cancel, Ctrl-C, a child that stopped) while they are removed.
const removeScratch = async dir => {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    return true;
  } catch {
    return false;
  }
};

/**
 * Fetches the packages of release `commit` into pnpm's store (see the top of this file). Answers `{ ok, detail }`;
 * never throws. `signal` stops it (a cancelled update); `pnpm`, `env`, `timeoutMs`: as runInstall's.
 */
export async function prefetchPackages({ rootDir, commit, pnpm = pnpmCommand(), env = process.env, timeoutMs = PREFETCH_TIMEOUT_MS, signal, log = () => undefined }) {
  const dir = prefetchDir(rootDir);
  const said = result => {
    log(result.ok ? 'The new version\'s packages were downloaded while Soldeck ran.'
      : `The new version's packages were not downloaded ahead (${result.detail}); the install after the stop downloads them.`);
    return result;
  };
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit)) return said({ ok: false, detail: 'no release commit' });
  if (!pnpm) return said({ ok: false, detail: 'pnpm was not found' });
  if (signal?.aborted) return said({ ok: false, detail: 'it was stopped' });
  try {
    await removeScratch(dir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const files = {};
    for (const name of PREFETCH_FILES) {
      const answer = await runGit(rootDir, ['cat-file', 'blob', `${commit}:${name}`]);
      if (answer.code === 0) files[name] = answer.stdout;
    }
    if (!files['pnpm-lock.yaml']) return said({ ok: false, detail: 'the release has no pnpm-lock.yaml' });
    for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), bytes, { mode: 0o600 });
    if (!files['pnpm-workspace.yaml']) writeFileSync(join(dir, 'pnpm-workspace.yaml'), '', { mode: 0o600 });
    const storeDir = storeDirFrom(files['pnpm-workspace.yaml']?.toString('utf8'), rootDir);
    const args = ['fetch', '--ignore-scripts', ...(storeDir ? [`--store-dir=${storeDir}`] : [])];
    return said(await runPnpm({ cwd: dir, args, label: 'pnpm fetch', pnpm, env, timeoutMs, signal, logDir: rootDir }));
  } catch (error) {
    return said({ ok: false, detail: error?.message ?? String(error) });
  } finally {
    if (!await removeScratch(dir)) log(`The scratch folder ${dir} could not be removed; the next update removes it first.`);
  }
}
