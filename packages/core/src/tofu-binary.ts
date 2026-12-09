/**
 * Which OpenTofu program Soldeck runs.
 *
 * The worker (apps/worker/src/tofu-command.ts) and the start-up check (scripts/soldeck/checks.ts)
 * both ask this one function, so the check cannot pass for a program the worker then fails to start.
 *
 * `SOLDECK_TOFU_BIN`:
 * - empty or blank: `tofu`, found on PATH;
 * - surrounding spaces and one pair of surrounding quotes are removed;
 * - a bare name (`tofu`, `tofu-1.10`) is found on PATH;
 * - a relative path (`bin/tofu`, `.\tools\tofu.exe`) is relative to the repository root, whatever
 *   folder the caller runs in. On Windows that includes a path that starts with a slash but names
 *   no drive (`\tools\tofu.exe`): it is read on the drive of the repository, not on the drive of
 *   whatever folder the caller happens to run in;
 * - a Windows path that names a drive but no folder on it (`C:tofu.exe`) is refused: it means
 *   "in the folder that drive currently stands in", which differs from one process to the next;
 * - a `.cmd` or `.bat` file is refused, with or without dots or spaces after the name (Windows
 *   ignores those): Soldeck starts OpenTofu directly, without a shell.
 *
 * What comes out is `tofu`, a bare name, or a path that means the same file in every process.
 *
 * Pure: it reads nothing but the value it is given.
 */
import { posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TOFU_BINARY_SETTING = 'SOLDECK_TOFU_BIN';

/** The setting names a program Soldeck cannot start. The message names the setting and no path. */
export class TofuBinaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TofuBinaryError';
  }
}

export interface TofuBinary {
  /** What to start: `tofu`, a bare name, or an absolute path. */
  file: string;
  /** True when `SOLDECK_TOFU_BIN` chose it. */
  configured: boolean;
}

export interface TofuBinaryOptions {
  /** Default: the root of this repository. */
  repositoryRoot?: string;
  platform?: NodeJS.Platform;
}

const REPOSITORY_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export const TOFU_BINARY_SCRIPT_REFUSAL =
  `${TOFU_BINARY_SETTING} names a .cmd or .bat file. Soldeck starts OpenTofu directly, so set it to the tofu program itself (tofu.exe on Windows), or remove it to use tofu from PATH.`;

export const TOFU_BINARY_DRIVE_RELATIVE_REFUSAL =
  `${TOFU_BINARY_SETTING} names a drive without a folder on it (for example C:tofu.exe). Set it to the full path of the tofu program (for example C:\\tools\\tofu.exe), or remove it to use tofu from PATH.`;

/** A system error code (ENOENT, EACCES, EINVAL...): the program was never started. An exit code is a number. */
const START_FAILURE_CODE = /^(E[A-Z0-9]+|UNKNOWN)$/;

/**
 * The system's code for a program that could not be started, from what Node reports, or null when
 * the error is something else (the program ran and failed). `thrown` is true for an error Node
 * threw instead of starting anything: it refuses some files itself, and that is a start failure
 * whatever its code.
 */
export function tofuStartFailureCode(error: unknown, thrown = false): string | null {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if (typeof code === 'string' && START_FAILURE_CODE.test(code)) return code;
  return thrown ? 'UNKNOWN' : null;
}

/** The sentence for a program that could not be started (`code` is the system's error code, for example ENOENT or EACCES). */
export function tofuStartFailureMessage(binary: Pick<TofuBinary, 'configured'>, code: string): string {
  if (binary.configured) {
    return code === 'ENOENT'
      ? `${TOFU_BINARY_SETTING} names a program that does not exist. Set it to the full path of the tofu program, or remove it to use tofu from PATH.`
      : `${TOFU_BINARY_SETTING} names a program that could not be started (${code}). Set it to the full path of the tofu program, or remove it to use tofu from PATH.`;
  }
  return code === 'ENOENT'
    ? 'The OpenTofu CLI is unavailable on this worker.'
    : `OpenTofu could not be started (${code}). Reinstall OpenTofu, or set ${TOFU_BINARY_SETTING} to the full path of the tofu program.`;
}

export function resolveTofuBinary(env: Record<string, string | undefined> = process.env, options: TofuBinaryOptions = {}): TofuBinary {
  let value = (env[TOFU_BINARY_SETTING] ?? '').trim();
  const quoted = /^(["'])(.*)\1$/s.exec(value);
  if (quoted) value = quoted[2]!.trim();
  if (!value) return { file: 'tofu', configured: false };
  const windows = (options.platform ?? process.platform) === 'win32';
  // Windows drops dots and spaces at the end of a file name: `tofu.cmd.` is `tofu.cmd`.
  if (/\.(cmd|bat)$/i.test(windows ? value.replace(/[. ]+$/, '') : value)) throw new TofuBinaryError(TOFU_BINARY_SCRIPT_REFUSAL);
  const path = windows ? win32 : posix;
  const root = options.repositoryRoot ?? REPOSITORY_ROOT;
  if (windows) {
    // `C:tofu.exe`: a drive, and then no slash. Not a bare name, and not a place that stays put.
    if (/^[A-Za-z]:(?![\\/])/.test(value)) throw new TofuBinaryError(TOFU_BINARY_DRIVE_RELATIVE_REFUSAL);
    const hasFolder = value.includes('/') || value.includes('\\');
    if (!hasFolder) return { file: value, configured: true };
    // With a drive (`C:\x`) or a server (`\\server\share\x`) it is a whole path already. `\x` and `/x`
    // name no drive: Node calls them absolute, yet they mean another file on every drive.
    const whole = /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]/.test(value);
    return { file: whole ? value : path.resolve(root, value), configured: true };
  }
  const hasFolder = value.includes('/');
  if (!hasFolder || path.isAbsolute(value)) return { file: value, configured: true };
  return { file: path.resolve(root, value), configured: true };
}
