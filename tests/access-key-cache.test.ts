/**
 * The access key a running process remembers (packages/core/src/local-access-key.ts).
 *
 * Reading the key file for every request is too slow, so the process remembers the key together
 * with a stamp of the file it was read from, and reads again when the stamp changes. That is only
 * right when the key and the stamp belong to the same file: a key read from the old file must
 * never be remembered under the stamp of the file that replaced it, because then the old key
 * (the one `pnpm access-link --reset` just withdrew) would go on working with nothing left to
 * notice it.
 */
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

type Fs = typeof import('node:fs');
/** What the tests put between the code and the file system, for one file. */
const hooks = vi.hoisted(() => ({
  afterRead: null as null | ((file: string) => void),
  stat: null as null | ((file: string, real: () => unknown) => unknown),
  reads: 0,
}));

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<Fs>();
  return {
    ...actual,
    readFileSync: ((file: string, ...rest: unknown[]) => {
      const content = (actual.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
      if (typeof file === 'string' && file.endsWith('access-key')) {
        hooks.reads++;
        const hook = hooks.afterRead;
        hooks.afterRead = null;
        hook?.(file);
      }
      return content;
    }) as Fs['readFileSync'],
    statSync: ((file: string, ...rest: unknown[]) => {
      const real = () => (actual.statSync as (...args: unknown[]) => unknown)(file, ...rest);
      return hooks.stat && typeof file === 'string' && file.endsWith('access-key') ? hooks.stat(file, real) : real();
    }) as Fs['statSync'],
  };
});

const { ACCESS_KEY_RECHECK_MS, cookieCarriesKey, forgetCachedAccessKey, readOrCreateAccessKey, resetAccessKey } =
  await import('../packages/core/src/local-access-key');

let folder: string;
const otherKey = (key: string) => `${key.slice(0, -1)}${key.endsWith('A') ? 'B' : 'A'}`;

/** Puts another key file in place of `file`, the way a reset does: written next to it, then moved over it. */
function replaceWith(file: string, key: string) {
  const next = `${file}.next`;
  writeFileSync(next, `${key}\n`, { mode: 0o600 });
  renameSync(next, file);
}

beforeEach(() => {
  folder = path.join(mkdtempSync(path.join(tmpdir(), 'soldeck-access-cache-')), 'settings');
  forgetCachedAccessKey();
  hooks.afterRead = null;
  hooks.stat = null;
  hooks.reads = 0;
});

afterEach(() => {
  hooks.afterRead = null;
  hooks.stat = null;
  vi.restoreAllMocks();
  rmSync(path.dirname(folder), { recursive: true, force: true });
  forgetCachedAccessKey();
});

describe('the key a process remembers', () => {
  test('a key read from the file that was just replaced is not remembered: the new file is read', () => {
    const old = readOrCreateAccessKey(folder);
    const replacement = otherKey(old);
    forgetCachedAccessKey();
    // The file is replaced after this process read the old one and before it looks at the file again.
    hooks.afterRead = file => replaceWith(file, replacement);
    const read = readOrCreateAccessKey(folder);
    expect(read).toBe(replacement);
    // And it stays that way: the withdrawn key is not accepted, now or later.
    for (let again = 0; again < 3; again++) {
      expect(readOrCreateAccessKey(folder)).toBe(replacement);
      expect(cookieCarriesKey(`soldeck_access=${old}`, readOrCreateAccessKey(folder))).toBe(false);
    }
  });

  test('the same while the key is remembered: a replacement during the next read is seen', () => {
    const first = readOrCreateAccessKey(folder);
    const second = otherKey(first);
    const third = `${second.slice(0, -2)}${second.endsWith('AA') ? 'BB' : 'AA'}`;
    // Replaced once (the stamp changes, so the file is read again), and again during that very read.
    replaceWith(path.join(folder, 'access-key'), second);
    hooks.afterRead = file => replaceWith(file, third);
    expect(readOrCreateAccessKey(folder)).toBe(third);
    expect(readOrCreateAccessKey(folder)).toBe(third);
  });

  test('a reset by this process, or by another one, is seen by the next read', () => {
    const before = readOrCreateAccessKey(folder);
    resetAccessKey(folder);
    const after = readOrCreateAccessKey(folder);
    expect(after).not.toBe(before);
    expect(readOrCreateAccessKey(folder)).toBe(after);
    const other = otherKey(after);
    replaceWith(path.join(folder, 'access-key'), other);
    expect(readOrCreateAccessKey(folder)).toBe(other);
  });

  test('the file is read once, not for every request, and again after a short while even when its stamp says nothing changed', () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const old = readOrCreateAccessKey(folder);
    const readsAfterFirst = hooks.reads;
    for (let request = 0; request < 50; request++) expect(readOrCreateAccessKey(folder)).toBe(old);
    expect(hooks.reads).toBe(readsAfterFirst);

    // A file system that reports the same stamp for another file (coarse times, a reused file number).
    const frozen = hooks.stat = ((): ((file: string, real: () => unknown) => unknown) => {
      let first: unknown;
      return (_file, real) => (first ??= real());
    })();
    expect(frozen).toBeTypeOf('function');
    readOrCreateAccessKey(folder);
    const replacement = otherKey(old);
    replaceWith(path.join(folder, 'access-key'), replacement);
    // Within the short while the remembered key answers: that is the price of not reading every time.
    now += ACCESS_KEY_RECHECK_MS - 1;
    expect(readOrCreateAccessKey(folder)).toBe(old);
    // After it the file is read again, whatever its stamp says.
    now += 1;
    expect(readOrCreateAccessKey(folder)).toBe(replacement);
    expect(ACCESS_KEY_RECHECK_MS).toBeLessThanOrEqual(2_000);
  });
});
