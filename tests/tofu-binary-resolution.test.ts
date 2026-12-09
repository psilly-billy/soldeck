/**
 * Which OpenTofu program Soldeck starts (packages/core/src/tofu-binary.ts), and the start-up
 * check that starts it (scripts/soldeck/checks.ts).
 *
 * The check and the worker run in different folders, possibly on different drives. A setting that
 * means "wherever this process happens to stand" would let the check pass for one program while the
 * worker starts another, so what the one function answers must mean the same file in every process.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { win32 } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { resolveTofuBinary as workerResolution } from '../apps/worker/src/tofu-command';
import {
  resolveTofuBinary, TOFU_BINARY_DRIVE_RELATIVE_REFUSAL, TOFU_BINARY_SCRIPT_REFUSAL, TofuBinaryError, tofuStartFailureCode,
} from '../packages/core/src/tofu-binary';
import { checkTofu, startTofuDirectly } from '../scripts/soldeck/checks';

const WINDOWS = { platform: 'win32' as const, repositoryRoot: 'D:\\code\\soldeck' };
const LINUX = { platform: 'linux' as const, repositoryRoot: '/home/me/soldeck' };
const on = (value: string, options: typeof WINDOWS | typeof LINUX) => resolveTofuBinary({ SOLDECK_TOFU_BIN: value }, options);

/** True when `file` names the same file whatever folder, and whatever drive, a Windows process stands in. */
const sameEverywhere = (file: string) => win32.resolve('C:\\a', file) === win32.resolve('E:\\b\\c', file);

describe('the program SOLDECK_TOFU_BIN names is the same file in every process', () => {
  test('the worker and the start-up check ask the same function', () => {
    expect(workerResolution).toBe(resolveTofuBinary);
  });

  test('Windows: a path that starts with a slash but names no drive is read on the drive of the repository', () => {
    for (const [value, file] of [
      ['\\tools\\tofu.exe', 'D:\\tools\\tofu.exe'],
      ['/tools/tofu.exe', 'D:\\tools\\tofu.exe'],
      ['\\tofu.exe', 'D:\\tofu.exe'],
      ['"\\tools\\tofu.exe"', 'D:\\tools\\tofu.exe'],
    ]) {
      const binary = on(value, WINDOWS);
      expect(binary, value).toEqual({ file, configured: true });
      expect(sameEverywhere(binary.file), value).toBe(true);
    }
    // Left as it was written, it would be another file on every drive.
    expect(sameEverywhere('\\tools\\tofu.exe')).toBe(false);
    // The repository on another drive: that drive.
    expect(resolveTofuBinary({ SOLDECK_TOFU_BIN: '\\tools\\tofu.exe' }, { platform: 'win32', repositoryRoot: 'C:\\soldeck' }).file).toBe('C:\\tools\\tofu.exe');
  });

  test('Windows: a drive without a folder on it is refused, with what to set instead', () => {
    expect(sameEverywhere('C:tofu.exe')).toBe(false);
    for (const value of ['C:tofu.exe', 'c:tofu.exe', 'C:tools\\tofu.exe', 'C:tools/tofu.exe', 'C:', 'C:.\\tofu.exe', ' C:tofu.exe ', '"C:tofu.exe"', 'z:tofu']) {
      let caught: unknown;
      try {
        on(value, WINDOWS);
      } catch (error) {
        caught = error;
      }
      expect(caught, value).toBeInstanceOf(TofuBinaryError);
      expect((caught as Error).message, value).toBe(TOFU_BINARY_DRIVE_RELATIVE_REFUSAL);
    }
    // The message names the setting and an example, never the value.
    expect(TOFU_BINARY_DRIVE_RELATIVE_REFUSAL).toContain('SOLDECK_TOFU_BIN');
    expect(TOFU_BINARY_DRIVE_RELATIVE_REFUSAL).toContain('C:\\tools\\tofu.exe');
  });

  test('Windows: every other kind of value means one file, and a whole path is left as it was written', () => {
    for (const [value, file] of [
      ['C:\\tools\\tofu.exe', 'C:\\tools\\tofu.exe'],
      ['C:/tools/tofu.exe', 'C:/tools/tofu.exe'],
      ['c:\\Program Files\\OpenTofu\\tofu.exe', 'c:\\Program Files\\OpenTofu\\tofu.exe'],
      ['\\\\server\\share\\tofu.exe', '\\\\server\\share\\tofu.exe'],
      ['//server/share/tofu.exe', '//server/share/tofu.exe'],
      ['bin\\tofu.exe', 'D:\\code\\soldeck\\bin\\tofu.exe'],
      ['.\\tools\\tofu.exe', 'D:\\code\\soldeck\\tools\\tofu.exe'],
      ['..\\tofu.exe', 'D:\\code\\tofu.exe'],
      ['bin/tofu.exe', 'D:\\code\\soldeck\\bin\\tofu.exe'],
    ]) {
      const binary = on(value, WINDOWS);
      expect(binary, value).toEqual({ file, configured: true });
      expect(sameEverywhere(binary.file), value).toBe(true);
    }
    // A bare name is found on PATH, in every process alike.
    for (const value of ['tofu', 'tofu.exe', 'tofu-1.10']) expect(on(value, WINDOWS), value).toEqual({ file: value, configured: true });
    for (const value of ['', '   ', '""']) expect(on(value, WINDOWS), value).toEqual({ file: 'tofu', configured: false });
  });

  test('Linux and macOS: nothing changed, and a colon is part of a name', () => {
    for (const [value, file] of [
      ['/usr/local/bin/tofu', '/usr/local/bin/tofu'],
      ['bin/tofu', '/home/me/soldeck/bin/tofu'],
      ['./tofu', '/home/me/soldeck/tofu'],
      ['tofu', 'tofu'],
      ['C:tofu.exe', 'C:tofu.exe'],
      ['\\tools\\tofu.exe', '\\tools\\tofu.exe'],
      ['tofu.cmd.', 'tofu.cmd.'],
    ]) {
      expect(on(value, LINUX), value).toEqual({ file, configured: true });
    }
  });

  test('a .cmd or .bat file is refused, also with the dots and spaces Windows ignores after a name', () => {
    for (const value of ['tofu.cmd', 'tofu.bat', 'C:\\tools\\tofu.CMD', 'tofu.cmd.', 'tofu.cmd..', 'tofu.bat ', 'tofu.cmd. .', '"C:\\tools\\tofu.cmd."', 'bin\\tofu.bat.']) {
      expect(() => on(value, WINDOWS), value).toThrow(TOFU_BINARY_SCRIPT_REFUSAL);
    }
    for (const value of ['tofu.cmd', '/opt/tofu.bat']) expect(() => on(value, LINUX), value).toThrow(TOFU_BINARY_SCRIPT_REFUSAL);
    // A name that only contains the letters is a program like any other.
    for (const value of ['tofu.cmd.exe', 'cmd', 'tofu.bat.old']) expect(on(value, WINDOWS).file, value).toBe(value);
  });
});

describe('the start-up check and a program that cannot be started', () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), 'soldeck-tofu-binary-'));
  });
  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  /** A stand-in for `execFile` that refuses the file itself, as Node does for some files, before anything runs. */
  const refusing = (error: unknown) => (() => { throw error; }) as unknown as typeof execFile;

  test('a program Node refuses to start is a start failure, never an error thrown at the caller', async () => {
    const invalid = Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' });
    expect(await startTofuDirectly('tofu.ps1', ['version'], 1_000, refusing(invalid))).toEqual({ ok: false, stdout: '', startError: 'EINVAL' });
    // Whatever was thrown: nothing was started.
    for (const thrown of [new TypeError('The "file" argument must be of type string'), new Error('no code'), 'text', null, Object.assign(new Error('x'), { code: 7 })]) {
      expect(await startTofuDirectly('tofu', ['version'], 1_000, refusing(thrown)), String(thrown)).toEqual({ ok: false, stdout: '', startError: 'UNKNOWN' });
    }
  });

  test('the check then says what to set, as for any program that could not be started', async () => {
    const invalid = Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' });
    const start = (file: string, args: string[]) => startTofuDirectly(file, args, 1_000, refusing(invalid));
    const configured = await checkTofu({ SOLDECK_TOFU_BIN: path.join(folder, 'tofu.ps1') }, start);
    expect(configured).toMatchObject({ title: 'OpenTofu', status: 'warn', need: 'deploy' });
    expect(configured.detail).toBe('SOLDECK_TOFU_BIN names a program that could not be started (EINVAL). Set it to the full path of the tofu program, or remove it to use tofu from PATH.');
    expect(configured.detail).not.toContain(folder);
    const unknown = await checkTofu({}, (file, args) => startTofuDirectly(file, args, 1_000, refusing(new Error('odd'))));
    expect(unknown).toMatchObject({ status: 'warn' });
    expect(unknown.detail).toContain('could not be started (UNKNOWN)');
  });

  test.runIf(process.platform === 'win32')('Windows, for real: a script file under another name makes Node throw, and the check still answers', async () => {
    // Node refuses to start a .cmd file without a shell, and throws while doing so.
    const script = path.join(folder, 'tofu.cmd');
    writeFileSync(script, '@echo OpenTofu v1.10.0\r\n');
    expect(() => execFile(script, ['version'], () => undefined)).toThrow();
    const started = await startTofuDirectly(script, ['version'], 5_000);
    expect(started.ok).toBe(false);
    expect(started.startError).toBe('EINVAL');
    // What the setting cannot say by its name (`tofu.cmd.` is refused before this) the start still catches.
    const result = await checkTofu({}, () => startTofuDirectly(script, ['version'], 5_000));
    expect(result).toMatchObject({ title: 'OpenTofu', status: 'warn' });
  });

  test('a value the setting refuses is reported by the check and nothing is started', async () => {
    const start = vi.fn(async () => ({ ok: true, stdout: 'OpenTofu v1.10.0' }));
    if (process.platform === 'win32') {
      const result = await checkTofu({ SOLDECK_TOFU_BIN: 'C:tofu.exe' }, start);
      expect(result).toMatchObject({ status: 'warn', detail: TOFU_BINARY_DRIVE_RELATIVE_REFUSAL });
    }
    const script = await checkTofu({ SOLDECK_TOFU_BIN: 'tofu.cmd' }, start);
    expect(script).toMatchObject({ status: 'warn', detail: TOFU_BINARY_SCRIPT_REFUSAL });
    expect(start).not.toHaveBeenCalled();
  });

  test('the check starts exactly the file the worker would start', async () => {
    const start = vi.fn(async () => ({ ok: true, stdout: 'OpenTofu v1.10.0' }));
    for (const value of process.platform === 'win32' ? ['\\tools\\tofu.exe', 'bin\\tofu.exe', 'C:\\tools\\tofu.exe', 'tofu'] : ['/opt/tofu', 'bin/tofu', 'tofu']) {
      start.mockClear();
      const env = { SOLDECK_TOFU_BIN: value };
      expect((await checkTofu(env, start)).status, value).toBe('pass');
      expect(start).toHaveBeenCalledWith(workerResolution(env).file, ['version']);
      // A bare name is looked up on PATH; anything with a folder in it is one file wherever the process stands.
      if (process.platform === 'win32' && value !== 'tofu') expect(sameEverywhere(workerResolution(env).file), value).toBe(true);
    }
  });

  test('what counts as "never started"', () => {
    expect(tofuStartFailureCode(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe('ENOENT');
    expect(tofuStartFailureCode(Object.assign(new Error('x'), { code: 'EACCES' }))).toBe('EACCES');
    // An exit code is a number: the program ran.
    expect(tofuStartFailureCode(Object.assign(new Error('x'), { code: 1 }))).toBeNull();
    expect(tofuStartFailureCode(new Error('x'))).toBeNull();
    expect(tofuStartFailureCode(new Error('x'), true)).toBe('UNKNOWN');
    expect(tofuStartFailureCode(Object.assign(new Error('x'), { code: 'EINVAL' }), true)).toBe('EINVAL');
  });
});
