/**
 * Opening a one-time link in the default browser of the operating-system user who runs Soldeck.
 *
 * Used by `pnpm start` (the first browser is linked without the user copying anything) and by the
 * "Link this browser" button on the page an unlinked browser sees. The browser that opens belongs
 * to the user who runs Soldeck, on that user's desktop: the person at that keyboard gets a linked
 * tab, and whoever else asked gets nothing, because the link is never sent back to the asker.
 *
 * The link carries a ticket, which is a secret for as long as it is unused. So it must not appear
 * where other users of the computer can read it:
 * - Windows: the link is an argument of the program that opens it. Other users cannot read the
 *   arguments of this user's programs there.
 * - macOS, Linux and others: every user can read the arguments of every program (`ps`). The link
 *   is written to a file only this user can read, in the key folder, and the browser is asked to
 *   open that file; the page in it sends the browser on to the link. Only the file's path is an
 *   argument.
 *
 * Node only: import it by path. Nothing here throws; opening a browser is a convenience.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readdirSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { accessDirectory } from './local-access-key';

export const OPEN_BROWSER_SETTING = 'SOLDECK_OPEN_BROWSER';

type Env = Record<string, string | undefined>;

const isSet = (value: string | undefined) => Boolean(value && value.trim() && !['0', 'false', 'no', 'off'].includes(value.trim().toLowerCase()));

/** True when `SOLDECK_OPEN_BROWSER` turns the opening off (`0`, `false`, `no` or `off`). */
export function browserOpeningTurnedOff(env: Env = process.env): boolean {
  const value = env[OPEN_BROWSER_SETTING]?.trim().toLowerCase();
  return value !== undefined && ['0', 'false', 'no', 'off'].includes(value);
}

/**
 * True when this process has a desktop to open a browser on. Not in a test runner, on a build
 * server, or in a remote shell (the browser would open on the far computer's screen, if at all).
 * Linux and the other systems need a display.
 */
export function hasDesktop(env: Env = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (isSet(env.VITEST) || env.NODE_ENV?.trim().toLowerCase() === 'test') return false;
  if (isSet(env.CI)) return false;
  if (env.SSH_CONNECTION?.trim() || env.SSH_CLIENT?.trim() || env.SSH_TTY?.trim()) return false;
  if (platform === 'win32' || platform === 'darwin') return true;
  return Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
}

/** Why Soldeck does not open a browser here, or null when it can. */
export function browserOpeningUnavailable(env: Env = process.env, platform: NodeJS.Platform = process.platform): 'off' | 'no_desktop' | null {
  if (browserOpeningTurnedOff(env)) return 'off';
  return hasDesktop(env, platform) ? null : 'no_desktop';
}

export interface OpenCommand {
  file: string;
  args: string[];
}

/** The program that opens `target` (a web address on Windows, a file address elsewhere) in the default browser. No shell. */
export function openCommand(target: string, env: Env = process.env, platform: NodeJS.Platform = process.platform): OpenCommand {
  if (platform === 'win32') {
    // The full path: a program named `rundll32` earlier on PATH must not be started instead.
    const root = env.SystemRoot?.trim() || env.SYSTEMROOT?.trim() || env.windir?.trim() || 'C:\\Windows';
    return { file: win32.join(root, 'System32', 'rundll32.exe'), args: ['url.dll,FileProtocolHandler', target] };
  }
  if (platform === 'darwin') return { file: '/usr/bin/open', args: [target] };
  return { file: 'xdg-open', args: [target] };
}

const OPEN_FILE_PATTERN = /^open-[0-9a-f]{16}\.html$/;
/** How long the page that sends the browser on to the link stays on disk. */
export const OPEN_FILE_LIFETIME_MS = 60_000;

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** The page a browser is asked to open where the link itself must not be an argument: it goes on to the link at once. */
export function openFileHtml(url: string): string {
  const link = escapeHtml(url);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0;url=${link}">
<title>Opening Soldeck</title>
</head>
<body>
<p><a href="${link}" rel="noreferrer">Open Soldeck</a></p>
</body>
</html>
`;
}

function removeOldOpenFiles(folder: string, join: (...parts: string[]) => string, now: number): void {
  try {
    for (const name of readdirSync(folder)) {
      if (!OPEN_FILE_PATTERN.test(name)) continue;
      try {
        if (now - statSync(join(folder, name)).mtimeMs > OPEN_FILE_LIFETIME_MS) unlinkSync(join(folder, name));
      } catch { /* already gone */ }
    }
  } catch { /* no folder: nothing to tidy */ }
}

export interface OpenInBrowserOptions {
  env?: Env;
  platform?: NodeJS.Platform;
  /** The private folder the hand-over page is written to. Default: the key folder. */
  folder?: string;
  /** Tests: stands in for `child_process.spawn`. */
  spawn?: typeof nodeSpawn;
}

/**
 * Opens `url` in the default browser of the user this process runs as. True when the program that
 * opens it was started; false when it is turned off, there is no desktop, or the program could not
 * be started. Never throws, and never waits for the browser.
 */
export function openInBrowser(url: string, options: OpenInBrowserOptions = {}): Promise<boolean> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (browserOpeningUnavailable(env, platform)) return Promise.resolve(false);
  return new Promise(resolve => {
    let settled = false;
    const done = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      let target = url;
      if (platform !== 'win32') {
        const join = posix.join;
        const folder = options.folder ?? accessDirectory(env, platform);
        removeOldOpenFiles(folder, join, Date.now());
        const file = join(folder, `open-${randomBytes(8).toString('hex')}.html`);
        const handle = openSync(file, 'wx', 0o600);
        try {
          writeSync(handle, openFileHtml(url));
        } finally {
          closeSync(handle);
        }
        setTimeout(() => { try { unlinkSync(file); } catch { /* already gone */ } }, OPEN_FILE_LIFETIME_MS).unref();
        target = pathToFileURL(file, { windows: false }).href;
      }
      const command = openCommand(target, env, platform);
      // The comment keeps Next.js from tracing the whole project for this call: it runs a browser opener, no file of ours.
      const child = (options.spawn ?? nodeSpawn)(/*turbopackIgnore: true*/ command.file, command.args, { stdio: 'ignore', detached: true, windowsHide: true });
      child.once('error', () => done(false));
      child.once('spawn', () => {
        child.unref();
        done(true);
      });
    } catch {
      done(false);
    }
  });
}
