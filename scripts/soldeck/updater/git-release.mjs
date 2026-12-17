// Getting a release with git, for the update from the app: fetch its tag from the official repository, check it
// is the release it says it is, and move this checkout to it (or back).
//
// What is checked before anything changes (prepareRelease), each a refusal with a plain sentence:
// - this checkout is a clone of the official repository, with no change to a tracked file;
// - the release is newer than this copy;
// - `refs/tags/v<version>` fetched from OFFICIAL_REPOSITORY_URL (a constant; the browser never names a ref or a
//   URL) into refs/soldeck-update/, is an annotated tag named exactly `v<version>`, and is signed with SSH by a
//   key listed for RELEASE_PRINCIPAL in `.github/allowed_signers` of the commit checked out now (not of the
//   release: a release cannot let in its own key). `git verify-tag` alone accepts any listed principal, so the
//   signature is checked with `ssh-keygen -Y verify -I <principal> -n git` directly;
// - the commit checked out now is an ancestor of the release (a fast-forward, nothing of this copy is lost);
// - package.json at the release has that version, a Node.js range this Node.js is in, the same pnpm major, and
//   no `soldeck.minAutoUpdateFrom` above this copy's version.
//
// git runs without a shell, prompts or credential helpers, with hooks pointed at an empty folder, without the
// file-system monitor, and over https only (`protocol.allow=never`, `protocol.https.allow=always`). A test passes
// a local repository as `remote`; only then is the file protocol allowed. Nothing in the environment can.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve, win32 } from 'node:path';
import { windowsSystemRoot } from '../../../packages/core/src/windows-system-root.mjs';
import { updateDir } from './state.mjs';
import { compareVersions, isReleaseVersion, nodeSatisfies } from './version.mjs';

export const OFFICIAL_REPOSITORY_URL = 'https://github.com/psilly-billy/soldeck.git';
/** The principal every release key is listed under in .github/allowed_signers. */
export const RELEASE_PRINCIPAL = 'soldeck-release@users.noreply.github.com';
export const ALLOWED_SIGNERS_PATH = '.github/allowed_signers';
export const UPDATE_REF_PREFIX = 'refs/soldeck-update/';
export const MANUAL_STEPS = 'Update by hand instead: docs/upgrading.md.';

/** The official repository as `origin` may spell it (the same rule as install-kind.ts). */
const OFFICIAL_ORIGIN = /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/)psilly-billy\/soldeck(?:\.git)?\/?$/i;

const FETCH_TIMEOUT_MS = 5 * 60 * 1000;
const GIT_TIMEOUT_MS = 60 * 1000;

/** A refusal or failure, with a code for tests and a sentence for the user. */
export class ReleaseError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ReleaseError';
    this.code = code;
  }
}

/** The environment git runs with: none of the caller's GIT_* settings, no prompt of any kind, English messages. */
function gitEnvironment() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^GIT_/i.test(key) || /^SSH_ASKPASS$/i.test(key)) continue;
    env[key] = value;
  }
  return { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C', LANGUAGE: 'C' };
}

/** An empty folder for core.hooksPath, so no hook of this checkout runs during an update. */
function emptyHooksDir(rootDir) {
  const dir = join(updateDir(rootDir), 'no-hooks');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** The `-c` settings every git command of the updater gets. */
export function hardenedGitConfig(rootDir, { allowFile = false } = {}) {
  return [
    '-c', `core.hooksPath=${emptyHooksDir(rootDir)}`, '-c', 'core.fsmonitor=false',
    '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', ...(allowFile ? ['-c', 'protocol.file.allow=always'] : []),
    '-c', 'credential.helper=', '-c', 'advice.detachedHead=false',
  ];
}

/**
 * Runs git in `rootDir` and answers `{ code, stdout (Buffer), stderr }`. Never through a shell; in its own process
 * group, so a Ctrl-C in the terminal does not reach it. Throws ReleaseError when git cannot be started.
 */
export function runGit(rootDir, args, { allowFile = false, timeoutMs = GIT_TIMEOUT_MS, input } = {}) {
  return new Promise((done, fail) => {
    const child = spawn('git', [...hardenedGitConfig(rootDir, { allowFile }), ...args], {
      cwd: rootDir, env: gitEnvironment(), shell: false, windowsHide: true, detached: true,
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', error => {
      clearTimeout(timer);
      fail(error.code === 'ENOENT'
        ? new ReleaseError('git_missing', `git was not found, so Soldeck cannot update this copy. ${MANUAL_STEPS}`)
        : error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      done({ code: code ?? (signal ? 1 : 0), stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8'), timedOut: signal === 'SIGKILL' });
    });
    if (input) child.stdin.end(input);
  });
}

const firstLine = text => String(text).split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1)?.slice(0, 300) ?? 'no details';

async function gitText(rootDir, args, options) {
  const result = await runGit(rootDir, args, options);
  if (result.code !== 0) throw new ReleaseError('git_failed', `git ${args[0]} failed: ${firstLine(result.stderr)}`);
  return result.stdout.toString('utf8').trim();
}

/** The same remote, spelt alike: a path compared resolved (and without case on Windows), a URL as it is. */
function sameRemote(origin, remote) {
  if (!origin) return false;
  const norm = value => {
    const text = value.trim().replace(/[\\/]+$/, '');
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return text;
    const path = resolve(text);
    return process.platform === 'win32' ? path.toLowerCase() : path;
  };
  return norm(origin) === norm(remote);
}

/** Where this checkout is: its commit, branch (null when detached), origin and changed tracked files. */
export async function readCheckout(rootDir) {
  const head = await gitText(rootDir, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const symbolic = await runGit(rootDir, ['symbolic-ref', '-q', '--short', 'HEAD']);
  const branch = symbolic.code === 0 ? symbolic.stdout.toString('utf8').trim() || null : null;
  const originAnswer = await runGit(rootDir, ['config', '--get', 'remote.origin.url']);
  const origin = originAnswer.code === 0 ? originAnswer.stdout.toString('utf8').trim() || null : null;
  const status = await runGit(rootDir, ['status', '--porcelain=v1', '-z', '--untracked-files=no']);
  if (status.code !== 0) throw new ReleaseError('git_failed', `git status failed: ${firstLine(status.stderr)}`);
  const changed = status.stdout.toString('utf8').split('\0').filter(Boolean).map(entry => entry.slice(3)).filter(Boolean);
  return { head, branch, origin, changed };
}

/** The parts of an annotated tag object (`git cat-file tag`): its headers, and the signed payload and signature. */
export function parseTag(raw) {
  const text = raw.toString('utf8');
  const split = text.indexOf('\n\n');
  const headerText = split === -1 ? text : text.slice(0, split);
  const headers = {};
  for (const line of headerText.split('\n')) {
    const space = line.indexOf(' ');
    if (space > 0 && !(line.slice(0, space) in headers)) headers[line.slice(0, space)] = line.slice(space + 1);
  }
  // The signature is the last block that starts a line; the payload is every byte before it (git's own rule).
  let at = -1;
  let kind = null;
  for (const [name, marker] of [['ssh', '-----BEGIN SSH SIGNATURE-----'], ['pgp', '-----BEGIN PGP SIGNATURE-----'], ['x509', '-----BEGIN SIGNED MESSAGE-----']]) {
    const index = raw.lastIndexOf(Buffer.from(`\n${marker}`, 'utf8'));
    if (index > at) {
      at = index;
      kind = name;
    }
  }
  return {
    object: headers.object ?? null, type: headers.type ?? null, tag: headers.tag ?? null,
    payload: at === -1 ? raw : raw.subarray(0, at + 1), signature: at === -1 ? null : raw.subarray(at + 1), signatureKind: kind,
  };
}

const isFile = path => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * ssh-keygen: on PATH, else Windows' own OpenSSH, else the one Git for Windows brings. Null when there is none.
 */
export function findSshKeygen(env = process.env, platform = process.platform) {
  const names = platform === 'win32' ? ['ssh-keygen.exe'] : ['ssh-keygen'];
  const pathValue = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  const dirs = pathValue.split(platform === 'win32' ? ';' : delimiter).filter(Boolean);
  if (platform === 'win32') {
    dirs.push(win32.join(windowsSystemRoot(env), 'System32', 'OpenSSH'));
    for (const key of ['ProgramFiles', 'ProgramW6432', 'LOCALAPPDATA']) {
      const base = Object.entries(env).find(([name]) => name.toLowerCase() === key.toLowerCase())?.[1];
      if (base) dirs.push(win32.join(base, ...(key === 'LOCALAPPDATA' ? ['Programs', 'Git'] : ['Git']), 'usr', 'bin'));
    }
  }
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = (platform === 'win32' ? win32 : { join }).join(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

function runProgram(program, args, input, timeoutMs = GIT_TIMEOUT_MS) {
  return new Promise((done, fail) => {
    const child = spawn(program, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => out.push(chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', error => {
      clearTimeout(timer);
      fail(error);
    });
    child.on('close', code => {
      clearTimeout(timer);
      done({ code: code ?? 1, output: Buffer.concat(out).toString('utf8') });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

/**
 * Checks that `signature` over `payload` was made by a key listed for RELEASE_PRINCIPAL in `.github/allowed_signers`
 * of commit `head` (what is installed). Throws ReleaseError otherwise; fails closed without ssh-keygen.
 */
export async function verifyReleaseSignature({ rootDir, head, payload, signature, sshKeygen }) {
  const program = sshKeygen ?? findSshKeygen();
  if (!program) {
    throw new ReleaseError('ssh_keygen_missing', 'Soldeck checks the signature of a release with ssh-keygen (part of OpenSSH), '
      + 'and it was not found on this computer, so the update was not started. Install the OpenSSH client (Windows: Settings → '
      + `System → Optional features → OpenSSH Client), then try again. ${MANUAL_STEPS}`);
  }
  const signers = await runGit(rootDir, ['show', `${head}:${ALLOWED_SIGNERS_PATH}`]);
  const listed = signers.code === 0 ? signers.stdout.toString('utf8') : '';
  if (!listed.split(/\r?\n/).some(line => line.trim() && !line.trim().startsWith('#'))) {
    throw new ReleaseError('no_signers', `This copy has no release keys in ${ALLOWED_SIGNERS_PATH}, so it cannot check a release. ${MANUAL_STEPS}`);
  }
  const dir = mkdtempSync(join(updateDir(rootDir), 'verify-'));
  try {
    const signersFile = join(dir, 'allowed_signers');
    const signatureFile = join(dir, 'tag.sig');
    writeFileSync(signersFile, listed.replace(/\r\n/g, '\n'), { mode: 0o600 });
    writeFileSync(signatureFile, signature, { mode: 0o600 });
    let answer;
    try {
      answer = await runProgram(program, ['-Y', 'verify', '-f', signersFile, '-I', RELEASE_PRINCIPAL, '-n', 'git', '-s', signatureFile], payload);
    } catch (error) {
      throw new ReleaseError('ssh_keygen_missing', `ssh-keygen could not be run (${error.message}), so the release's signature cannot be checked. ${MANUAL_STEPS}`);
    }
    const good = answer.code === 0 && answer.output.includes(`Good "git" signature for ${RELEASE_PRINCIPAL}`);
    if (!good) {
      throw new ReleaseError('bad_signature', 'The release tag is not signed by a Soldeck release key, so it was not installed. '
        + `ssh-keygen said: ${firstLine(answer.output)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function readJsonAt(rootDir, commit, path) {
  const answer = await runGit(rootDir, ['show', `${commit}:${path}`]);
  if (answer.code !== 0) return null;
  try {
    return JSON.parse(answer.stdout.toString('utf8'));
  } catch {
    return null;
  }
}

const pnpmMajor = text => /^pnpm@(\d+)\./.exec(typeof text === 'string' ? text : '')?.[1] ?? null;

/**
 * Everything before an update changes anything: the checkout, the fetch of the release tag and its checks (see the
 * top of this file). Answers what the update needs; throws ReleaseError with the reason otherwise.
 * `remote`: tests only, a local repository to fetch from instead of the official one.
 */
export async function prepareRelease({ rootDir, version, current, remote, sshKeygen, nodeVersion = process.version, log = () => undefined }) {
  if (!isReleaseVersion(version)) throw new ReleaseError('bad_version', `"${String(version).slice(0, 64)}" is not a release version.`);
  if (!isReleaseVersion(current)) throw new ReleaseError('bad_version', 'Soldeck could not read its own version from package.json.');
  if (compareVersions(version, current) <= 0) {
    throw new ReleaseError('not_newer', `Soldeck ${version} is not newer than this copy (${current}), so there is nothing to update.`);
  }
  const allowFile = remote !== undefined;
  const url = remote ?? OFFICIAL_REPOSITORY_URL;
  const checkout = await readCheckout(rootDir);
  const official = allowFile ? sameRemote(checkout.origin, remote) : OFFICIAL_ORIGIN.test(checkout.origin ?? '');
  if (!official) {
    throw new ReleaseError('not_official', 'This copy was cloned from somewhere other than github.com/psilly-billy/soldeck '
      + `(a fork or a mirror), so Soldeck does not update it. ${MANUAL_STEPS}`);
  }
  if (checkout.changed.length) {
    const shown = checkout.changed.slice(0, 10).join(', ') + (checkout.changed.length > 10 ? ` and ${checkout.changed.length - 10} more` : '');
    throw new ReleaseError('dirty', `Files of Soldeck in this folder were changed (${shown}). Undo or commit those changes, then update; or ${MANUAL_STEPS.charAt(0).toLowerCase()}${MANUAL_STEPS.slice(1)}`);
  }
  const tagName = `v${version}`;
  const ref = `${UPDATE_REF_PREFIX}${tagName}`;
  log(`Fetching ${tagName} from ${url}.`);
  const fetched = await runGit(rootDir, [
    'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--force', '--', url, `+refs/tags/${tagName}:${ref}`,
  ], { allowFile, timeoutMs: FETCH_TIMEOUT_MS });
  if (fetched.code !== 0) {
    throw new ReleaseError('fetch_failed', fetched.timedOut
      ? `Downloading ${tagName} from GitHub did not finish within ${FETCH_TIMEOUT_MS / 60_000} minutes. Try again later.`
      : `Soldeck could not download ${tagName} from GitHub (${firstLine(fetched.stderr)}). Try again later.`);
  }
  const type = await gitText(rootDir, ['cat-file', '-t', ref]);
  if (type !== 'tag') throw new ReleaseError('not_annotated', `${tagName} is not an annotated, signed release tag, so it was not installed.`);
  const tag = parseTag((await runGit(rootDir, ['cat-file', 'tag', ref])).stdout);
  if (tag.tag !== tagName) throw new ReleaseError('tag_name_mismatch', `The tag fetched as ${tagName} calls itself "${String(tag.tag).slice(0, 80)}", so it was not installed.`);
  if (tag.type !== 'commit' || !tag.object) throw new ReleaseError('not_annotated', `${tagName} does not point at a commit, so it was not installed.`);
  if (!tag.signature || tag.signatureKind !== 'ssh') throw new ReleaseError('unsigned', `${tagName} is not signed with a Soldeck release key, so it was not installed.`);
  await verifyReleaseSignature({ rootDir, head: checkout.head, payload: tag.payload, signature: tag.signature, sshKeygen });
  const commit = await gitText(rootDir, ['rev-parse', '--verify', `${ref}^{commit}`]);
  if (commit !== tag.object) throw new ReleaseError('not_annotated', `${tagName} does not point at the commit it names, so it was not installed.`);
  const ancestor = await runGit(rootDir, ['merge-base', '--is-ancestor', checkout.head, commit]);
  if (ancestor.code === 1) {
    throw new ReleaseError('not_ancestor', `This copy has commits that ${tagName} does not have (or is on another line of history), `
      + `so updating would lose them. ${MANUAL_STEPS}`);
  }
  if (ancestor.code !== 0) throw new ReleaseError('git_failed', `git merge-base failed: ${firstLine(ancestor.stderr)}`);
  const pkg = await readJsonAt(rootDir, commit, 'package.json');
  if (!pkg || pkg.version !== version) {
    throw new ReleaseError('version_mismatch', `package.json at ${tagName} does not say version ${version}, so it was not installed.`);
  }
  const minimum = pkg.soldeck?.minAutoUpdateFrom;
  if (isReleaseVersion(minimum) && compareVersions(current, minimum) < 0) {
    throw new ReleaseError('min_auto_update', `Soldeck ${version} cannot be installed from the app on ${current}: it needs ${minimum} or later first. ${MANUAL_STEPS}`);
  }
  if (nodeSatisfies(pkg.engines?.node, nodeVersion) === false) {
    throw new ReleaseError('node_version', `Soldeck ${version} needs Node.js ${pkg.engines.node}, and this is ${nodeVersion}. Install a matching Node.js, then update. ${MANUAL_STEPS}`);
  }
  const installed = await readJsonAt(rootDir, checkout.head, 'package.json');
  const wanted = pnpmMajor(pkg.packageManager);
  if (wanted && pnpmMajor(installed?.packageManager) && wanted !== pnpmMajor(installed.packageManager)) {
    throw new ReleaseError('package_manager', `Soldeck ${version} needs ${pkg.packageManager}, a different pnpm than this copy uses. ${MANUAL_STEPS}`);
  }
  log(`${tagName} is signed by a Soldeck release key and follows this copy (${checkout.head.slice(0, 12)} -> ${commit.slice(0, 12)}).`);
  return { version, tagName, ref, commit, oldHead: checkout.head, oldBranch: checkout.branch };
}

/** A git failure that may pass once a program lets go of a file (Windows), or another git is done. */
const BUSY_GIT = /unable to (?:unlink|create|write|open)|Permission denied|Device or resource busy|Invalid argument|being used by another process|index\.lock|cannot lock ref|Resource temporarily unavailable/i;

const pause = ms => new Promise(resolveTimer => setTimeout(resolveTimer, ms));

/**
 * Moves the checkout to `commit` and checks it got there, trying again (forced, to the same commit) when a file was
 * busy. First try: `merge --ff-only` on a branch, `checkout --detach` when detached. `attempts`/`pauseMs`: tests.
 */
async function moveCheckout(rootDir, { commit, branch, first, attempts = 5, pauseMs = 1_000, log }) {
  let lastError = 'no details';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const args = attempt === 1 && first ? first
      : branch ? ['checkout', '--force', '-B', branch, commit] : ['checkout', '--force', '--detach', commit];
    const result = await runGit(rootDir, args);
    const head = await runGit(rootDir, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (result.code === 0 && head.stdout.toString('utf8').trim() === commit) return;
    lastError = firstLine(result.stderr);
    log?.(`git ${args[0]} (attempt ${attempt}) failed: ${lastError}`);
    if (!BUSY_GIT.test(result.stderr) || attempt === attempts) break;
    await pause(pauseMs * attempt);
  }
  throw new ReleaseError('checkout_failed', `git could not change the files of this folder (${lastError}).`);
}

/** The refusals of applyRelease that come before it changes anything: a rollback has no checkout to undo then. */
export const NOTHING_CHANGED_CODES = Object.freeze(['checkout_moved', 'dirty', 'release_changed']);

/**
 * Moves this checkout to the release commit. Refuses, before it changes anything, when the checkout moved or files
 * changed since the release was prepared, or when the fetched tag (refs/soldeck-update/v<version>) no longer leads
 * to the commit that was checked then.
 */
export async function applyRelease({ rootDir, commit, oldHead, oldBranch, version, attempts, pauseMs, log }) {
  if (version !== undefined) {
    const peeled = await runGit(rootDir, ['rev-parse', '--verify', '--quiet', `${UPDATE_REF_PREFIX}v${version}^{commit}`]);
    const found = peeled.code === 0 ? peeled.stdout.toString('utf8').trim() : null;
    if (found !== commit) {
      throw new ReleaseError('release_changed', `The release tag of ${version} no longer leads to the commit that was checked (${commit.slice(0, 12)}), so the update stopped.`);
    }
  }
  const now = await readCheckout(rootDir);
  if (now.head !== oldHead || now.branch !== oldBranch) {
    throw new ReleaseError('checkout_moved', 'This folder was moved to another commit or branch while the update ran, so the update stopped.');
  }
  if (now.changed.length) throw new ReleaseError('dirty', `Files of Soldeck in this folder were changed while the update ran (${now.changed.slice(0, 10).join(', ')}).`);
  const first = oldBranch ? ['merge', '--ff-only', '--no-edit', commit] : ['checkout', '--detach', commit];
  await moveCheckout(rootDir, { commit, branch: oldBranch, first, attempts, pauseMs, log });
}

/** Puts the checkout back on the commit (and branch) it was on before the update, discarding what the update changed. */
export async function restoreCheckout({ rootDir, oldHead, oldBranch, attempts, pauseMs, log }) {
  await moveCheckout(rootDir, { commit: oldHead, branch: oldBranch, first: null, attempts, pauseMs, log });
}

/** Whether `rootDir` is a git checkout at all (an archive has no .git). */
export const isCheckout = rootDir => existsSync(join(rootDir, '.git'));
