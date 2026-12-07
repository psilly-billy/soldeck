/**
 * `install.sh` must be executable in git (mode 100755), or `./install.sh` fails on macOS and Linux
 * with "permission denied" straight after a clone (round 20).
 *
 * The mode is read from git's index, not from the file system: Windows has no executable bit, and
 * git on Windows keeps the recorded mode whatever the file on disk looks like. Outside a git
 * checkout (a downloaded archive) there is nothing to read, and the test is skipped.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, test } from 'vitest';

const rootDir = join(__dirname, '..');

function git(...args: string[]): { ok: boolean; out: string } {
  const result = spawnSync('git', args, { cwd: rootDir, encoding: 'utf8', windowsHide: true });
  return { ok: !result.error && result.status === 0, out: (result.stdout ?? '').trim() };
}

test('install.sh is executable in git (mode 100755)', context => {
  const inside = git('rev-parse', '--is-inside-work-tree');
  if (!inside.ok || inside.out !== 'true') {
    context.skip('Skipped: this is not a git checkout (or git is not installed), so the mode of install.sh cannot be read.');
    return;
  }
  // "100755 <object id> 0\tinstall.sh"
  const entry = git('ls-files', '-s', '--', 'install.sh');
  expect(entry.ok, 'git ls-files failed').toBe(true);
  expect(entry.out, 'install.sh is not tracked by git').not.toBe('');
  const mode = entry.out.split(/\s+/)[0];
  expect(
    mode,
    'install.sh is not executable in git. Fix it with: git update-index --chmod=+x install.sh',
  ).toBe('100755');
});
