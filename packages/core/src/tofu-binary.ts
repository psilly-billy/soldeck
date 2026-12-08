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
 *   folder the caller runs in;
 * - a `.cmd` or `.bat` file is refused: Soldeck starts OpenTofu directly, without a shell.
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
  if (/\.(cmd|bat)$/i.test(value)) throw new TofuBinaryError(TOFU_BINARY_SCRIPT_REFUSAL);
  const path = (options.platform ?? process.platform) === 'win32' ? win32 : posix;
  const hasFolder = value.includes('/') || (path === win32 && value.includes('\\'));
  if (!hasFolder || path.isAbsolute(value)) return { file: value, configured: true };
  return { file: path.resolve(options.repositoryRoot ?? REPOSITORY_ROOT, value), configured: true };
}
