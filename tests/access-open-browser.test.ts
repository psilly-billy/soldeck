/**
 * Opening the one-time link in the default browser (packages/core/src/local-access-open.ts), and
 * what `pnpm start` decides and says about it (scripts/soldeck/start-open.ts).
 *
 * No test starts a real program: a stand-in for `spawn` records what would have been started.
 */
import type { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  browserWasLinked, createAccessLinkTicket, forgetCachedAccessKey, noteBrowserLinked, readOrCreateAccessKey, resetAccessKey,
} from '../packages/core/src/local-access-key';
import {
  browserOpeningTurnedOff, browserOpeningUnavailable, hasDesktop, OPEN_BROWSER_SETTING, OPEN_FILE_LIFETIME_MS, openCommand, openFileHtml,
  openInBrowser,
} from '../packages/core/src/local-access-open';
import { openChoiceFromArgs, readyLines, repeatUntilDone, shouldOpenBrowser } from '../scripts/soldeck/start-open';

const LINK = `http://127.0.0.1:3000/api/access?link=${'T'.repeat(43)}&next=%2Fprojects%2Fp1%3Ftab%3Dmap`;
/** A desktop session, as each system shows it in the environment. */
const DESKTOP = { win32: { SystemRoot: 'C:\\Windows' }, darwin: {}, linux: { DISPLAY: ':0' } } as const;

interface Started { file: string; args: string[]; options: Record<string, unknown>; unref: number }

/** A stand-in for `spawn`: records the call and reports that the program started (or could not be). */
function spawnStandIn(outcome: 'spawn' | 'error' | 'throw' = 'spawn') {
  const started: Started[] = [];
  const spawn = ((file: string, args: string[], options: Record<string, unknown>) => {
    if (outcome === 'throw') throw new Error('spawn EINVAL');
    const child = new EventEmitter() as EventEmitter & { unref: () => void };
    const record: Started = { file, args, options, unref: 0 };
    child.unref = () => { record.unref++; };
    started.push(record);
    queueMicrotask(() => child.emit(outcome, outcome === 'error' ? new Error('ENOENT') : undefined));
    return child;
  }) as unknown as typeof nodeSpawn;
  return { spawn, started };
}

let folder: string;

beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), 'soldeck-open-browser-'));
  forgetCachedAccessKey();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(folder, { recursive: true, force: true });
  forgetCachedAccessKey();
});

describe('whether a browser can be opened from here', () => {
  test('the setting turns it off, and only the words that mean "off"', () => {
    expect(OPEN_BROWSER_SETTING).toBe('SOLDECK_OPEN_BROWSER');
    for (const value of ['0', 'false', 'no', 'off', 'OFF', ' False ', 'No']) {
      expect(browserOpeningTurnedOff({ SOLDECK_OPEN_BROWSER: value }), value).toBe(true);
      expect(browserOpeningUnavailable({ SOLDECK_OPEN_BROWSER: value, ...DESKTOP.win32 }, 'win32'), value).toBe('off');
    }
    for (const value of [undefined, '', '1', 'true', 'yes', 'on', 'auto']) {
      expect(browserOpeningTurnedOff({ SOLDECK_OPEN_BROWSER: value }), String(value)).toBe(false);
    }
  });

  test('there is a desktop on Windows and macOS, and on other systems where a display is set', () => {
    expect(hasDesktop({}, 'win32')).toBe(true);
    expect(hasDesktop({}, 'darwin')).toBe(true);
    expect(hasDesktop({}, 'linux')).toBe(false);
    expect(hasDesktop({ DISPLAY: ':0' }, 'linux')).toBe(true);
    expect(hasDesktop({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux')).toBe(true);
    expect(hasDesktop({ DISPLAY: '  ' }, 'linux')).toBe(false);
    expect(hasDesktop({ DISPLAY: ':0' }, 'freebsd')).toBe(true);
    expect(browserOpeningUnavailable({}, 'linux')).toBe('no_desktop');
    expect(browserOpeningUnavailable({ DISPLAY: ':0' }, 'linux')).toBeNull();
  });

  test('never in a test run, on a build server, or in a remote shell, whatever the system', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      for (const env of [
        { VITEST: 'true' }, { NODE_ENV: 'test' }, { NODE_ENV: ' Test ' }, { CI: 'true' }, { CI: '1' },
        { SSH_CONNECTION: '10.0.0.1 50000 10.0.0.2 22' }, { SSH_CLIENT: '10.0.0.1 50000 22' }, { SSH_TTY: '/dev/pts/0' },
      ] as Record<string, string>[]) {
        expect(hasDesktop({ ...DESKTOP[platform], ...env }, platform), `${platform} ${JSON.stringify(env)}`).toBe(false);
        expect(browserOpeningUnavailable({ ...DESKTOP[platform], ...env }, platform)).toBe('no_desktop');
      }
      // Set to "no", they do not count.
      for (const env of [{ CI: '0' }, { CI: 'false' }, { VITEST: '' }, { NODE_ENV: 'production' }, { SSH_TTY: ' ' }] as Record<string, string>[]) {
        expect(hasDesktop({ ...DESKTOP[platform], ...env }, platform), `${platform} ${JSON.stringify(env)}`).toBe(true);
      }
    }
    // This very test run: nothing here can open a browser by accident.
    expect(browserOpeningUnavailable()).not.toBeNull();
  });
});

describe('the program that opens the browser', () => {
  test('Windows: the system\'s own program by its full path, with the link as one argument and no shell', () => {
    expect(openCommand(LINK, { SystemRoot: 'D:\\WinNT' }, 'win32')).toEqual({
      file: 'D:\\WinNT\\System32\\rundll32.exe', args: ['url.dll,FileProtocolHandler', LINK],
    });
    expect(openCommand(LINK, { windir: 'C:\\Windows' }, 'win32').file).toBe('C:\\Windows\\System32\\rundll32.exe');
    expect(openCommand(LINK, {}, 'win32').file).toBe('C:\\Windows\\System32\\rundll32.exe');
    // A program of that name earlier on PATH is never what starts.
    expect(openCommand(LINK, { PATH: 'C:\\evil', SystemRoot: 'C:\\Windows' }, 'win32').file).toBe('C:\\Windows\\System32\\rundll32.exe');
  });

  test('macOS and Linux: the system\'s opener, with one argument', () => {
    expect(openCommand('file:///x.html', {}, 'darwin')).toEqual({ file: '/usr/bin/open', args: ['file:///x.html'] });
    expect(openCommand('file:///x.html', {}, 'linux')).toEqual({ file: 'xdg-open', args: ['file:///x.html'] });
  });

  test('Windows: the link itself is the argument (other users cannot read this user\'s arguments there)', async () => {
    const { spawn, started } = spawnStandIn();
    expect(await openInBrowser(LINK, { env: DESKTOP.win32, platform: 'win32', folder, spawn })).toBe(true);
    expect(started).toHaveLength(1);
    expect(started[0].file).toBe('C:\\Windows\\System32\\rundll32.exe');
    expect(started[0].args).toEqual(['url.dll,FileProtocolHandler', LINK]);
    // Started by itself, without a shell and without a window, and not waited for.
    expect(started[0].options).toEqual({ stdio: 'ignore', detached: true, windowsHide: true });
    expect(started[0].unref).toBe(1);
    expect(readdirSync(folder)).toEqual([]);
  });

  test.each(['darwin', 'linux'] as const)('%s: the link is never an argument; it is in a file only this user can read, which goes away', async platform => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { spawn, started } = spawnStandIn();
    expect(await openInBrowser(LINK, { env: DESKTOP[platform], platform, folder: folder.replace(/\\/g, '/'), spawn })).toBe(true);
    expect(started).toHaveLength(1);
    // Every user of the computer can read the arguments of every program: nothing of the link may be in them.
    const said = JSON.stringify(started[0]);
    expect(said).not.toContain('T'.repeat(43));
    expect(said).not.toContain('link=');
    expect(started[0].args).toHaveLength(1);
    expect(started[0].args[0]).toMatch(/^file:\/\/\/.+\/open-[0-9a-f]{16}\.html$/);
    const files = readdirSync(folder);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^open-[0-9a-f]{16}\.html$/);
    expect(started[0].args[0].endsWith(`/${files[0]}`)).toBe(true);
    const file = path.join(folder, files[0]);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    // The page sends the browser on to the link at once, and tells the next page nothing about where it came from.
    const html = readFileSync(file, 'utf8');
    expect(html).toBe(openFileHtml(LINK));
    expect(html).toContain(`<meta http-equiv="refresh" content="0;url=${LINK.replace(/&/g, '&amp;')}">`);
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    expect(html).not.toContain('<script');
    // Gone a minute later.
    vi.advanceTimersByTime(OPEN_FILE_LIFETIME_MS - 1);
    expect(existsSync(file)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(existsSync(file)).toBe(false);
  });

  test('a page left behind by a Soldeck that stopped is removed the next time, and nothing else in the folder is touched', async () => {
    const old = path.join(folder, `open-${'a'.repeat(16)}.html`);
    const fresh = path.join(folder, `open-${'b'.repeat(16)}.html`);
    const other = path.join(folder, 'open-notes.html');
    for (const file of [old, fresh, other, path.join(folder, 'access-key')]) writeFileSync(file, 'x');
    const longAgo = new Date(Date.now() - OPEN_FILE_LIFETIME_MS - 5_000);
    utimesSync(old, longAgo, longAgo);
    utimesSync(other, longAgo, longAgo);
    const { spawn } = spawnStandIn();
    await openInBrowser(LINK, { env: DESKTOP.linux, platform: 'linux', folder: folder.replace(/\\/g, '/'), spawn });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(path.join(folder, 'access-key'))).toBe(true);
  });

  test('the page escapes whatever is in the address', () => {
    const html = openFileHtml('http://127.0.0.1:3000/api/access?link=x&next="><script>alert(1)</script>');
    expect(html).not.toContain('<script');
    expect(html).toContain('&quot;&gt;&lt;script&gt;');
  });

  test('never throws and never starts anything where it must not', async () => {
    for (const [env, platform] of [
      [{ ...DESKTOP.win32, SOLDECK_OPEN_BROWSER: '0' }, 'win32'], [{ ...DESKTOP.win32, CI: 'true' }, 'win32'], [{}, 'linux'],
      [{ DISPLAY: ':0', SSH_CONNECTION: 'a b c d' }, 'linux'], [{ VITEST: 'true' }, 'darwin'],
    ] as [Record<string, string>, NodeJS.Platform][]) {
      const { spawn, started } = spawnStandIn();
      expect(await openInBrowser(LINK, { env, platform, folder, spawn }), JSON.stringify(env)).toBe(false);
      expect(started).toEqual([]);
      expect(readdirSync(folder)).toEqual([]);
    }
    // The program is missing, or the system refuses to start it.
    for (const outcome of ['error', 'throw'] as const) {
      const { spawn } = spawnStandIn(outcome);
      expect(await openInBrowser(LINK, { env: DESKTOP.win32, platform: 'win32', folder, spawn }), outcome).toBe(false);
    }
    // The private folder cannot be written.
    const { spawn, started } = spawnStandIn();
    expect(await openInBrowser(LINK, { env: DESKTOP.linux, platform: 'linux', folder: `${folder.replace(/\\/g, '/')}/missing/deeper`, spawn })).toBe(false);
    expect(started).toEqual([]);
  });
});

describe('whether a browser has been linked with the key in use', () => {
  test('not before one showed the key; remembered across restarts; forgotten when the key is replaced', () => {
    const key = readOrCreateAccessKey(folder);
    expect(browserWasLinked(folder)).toBe(false);
    // A link that was made but not used links nothing.
    createAccessLinkTicket(folder);
    expect(browserWasLinked(folder)).toBe(false);
    noteBrowserLinked(key, folder);
    expect(browserWasLinked(folder)).toBe(true);
    // Another process (the next `pnpm start`) reads it from the folder.
    forgetCachedAccessKey();
    expect(browserWasLinked(folder)).toBe(true);
    // The file says nothing about the key.
    const mark = readFileSync(path.join(folder, 'browser-linked'), 'utf8');
    expect(mark).not.toContain(key);
    expect(mark.trim()).toMatch(/^[0-9a-f]{64}$/);
    // `pnpm access-link --reset`: every browser must be linked again, so none is linked.
    resetAccessKey(folder);
    expect(browserWasLinked(folder)).toBe(false);
    noteBrowserLinked(readOrCreateAccessKey(folder), folder);
    expect(browserWasLinked(folder)).toBe(true);
  });

  test('a mark for another key, a damaged mark and a folder that cannot be read all mean "not linked", and nothing throws', () => {
    const key = readOrCreateAccessKey(folder);
    noteBrowserLinked(`${key.slice(0, -1)}${key.endsWith('A') ? 'B' : 'A'}`, folder);
    expect(browserWasLinked(folder)).toBe(false);
    writeFileSync(path.join(folder, 'browser-linked'), 'yes\n');
    expect(browserWasLinked(folder)).toBe(false);
    const nowhere = path.join(folder, 'access-key', 'no-such-folder');
    expect(() => noteBrowserLinked(key, nowhere)).not.toThrow();
    expect(browserWasLinked(nowhere)).toBe(false);
  });

  test('the mark is written once, not for every page view', () => {
    const key = readOrCreateAccessKey(folder);
    noteBrowserLinked(key, folder);
    const file = path.join(folder, 'browser-linked');
    const before = statSync(file);
    const longAgo = new Date(Date.now() - 60_000);
    utimesSync(file, longAgo, longAgo);
    for (let view = 0; view < 20; view++) noteBrowserLinked(key, folder);
    forgetCachedAccessKey();
    noteBrowserLinked(key, folder);
    expect(statSync(file).mtimeMs).toBeLessThan(before.mtimeMs);
    expect(readdirSync(folder).filter(name => name.startsWith('.browser-linked'))).toEqual([]);
  });
});

describe('pnpm start and the browser', () => {
  test('--open and --no-open; the later one wins; anything else leaves it to Soldeck', () => {
    expect(openChoiceFromArgs([])).toBe('auto');
    expect(openChoiceFromArgs(['--open'])).toBe('always');
    expect(openChoiceFromArgs(['--no-open'])).toBe('never');
    expect(openChoiceFromArgs(['--open', '--no-open'])).toBe('never');
    expect(openChoiceFromArgs(['--no-open', '--open'])).toBe('always');
    expect(openChoiceFromArgs(['--opens', '-open', 'open', '--OPEN'])).toBe('auto');
  });

  test('by itself it opens a tab only while no browser is linked: the first start, and the first after a reset', () => {
    expect(shouldOpenBrowser({ choice: 'auto', unavailable: null, linked: false })).toBe(true);
    // A restart with a linked browser: the user's own tab works, so no new one.
    expect(shouldOpenBrowser({ choice: 'auto', unavailable: null, linked: true })).toBe(false);
    // Asked for: a tab anyway.
    expect(shouldOpenBrowser({ choice: 'always', unavailable: null, linked: true })).toBe(true);
    for (const linked of [true, false]) {
      expect(shouldOpenBrowser({ choice: 'never', unavailable: null, linked })).toBe(false);
      // No desktop, or switched off in the settings: never, `--open` included.
      for (const unavailable of ['off', 'no_desktop'] as const) {
        for (const choice of ['auto', 'always', 'never'] as const) {
          expect(shouldOpenBrowser({ choice, unavailable, linked }), `${choice} ${unavailable}`).toBe(false);
        }
      }
    }
  });

  test('the link is always printed, opened or not', () => {
    const url = 'http://127.0.0.1:3000';
    const opened = readyLines({ link: LINK, url, opened: true });
    const notOpened = readyLines({ link: LINK, url, opened: false });
    for (const lines of [opened, notOpened]) {
      expect(lines).toContain(LINK);
      expect(lines).toContain('That link works once, for 10 minutes');
      expect(lines).toContain(`After that, ${url} is enough.`);
    }
    expect(opened.split('\n')[0]).toBe('it is opening in your browser.');
    expect(opened).toContain(`If no tab appears, open ${LINK}`);
    expect(notOpened.split('\n')[0]).toBe(`open ${LINK}`);
  });

  test('the wait for the server looks one look at a time and ends with the first look that says so, however slow a look is', async () => {
    // A look takes longer than the pause between looks, as a look at a server that is still compiling does.
    const pause = 10;
    const slow = 45;
    let running = 0;
    let most = 0;
    let looks = 0;
    let announced = 0;
    await new Promise<void>(resolve => {
      repeatUntilDone(pause, async () => {
        running += 1;
        most = Math.max(most, running);
        looks += 1;
        const ready = looks >= 3;
        await new Promise(done => setTimeout(done, slow));
        running -= 1;
        if (!ready) return false;
        announced += 1;
        setTimeout(resolve, 6 * slow);
        return true;
      });
    });
    // Never two looks at once, so never two that both find the server ready; and none after the one that did.
    expect(most).toBe(1);
    expect(announced).toBe(1);
    expect(looks).toBe(3);
  });

  test('the wait for the server goes on after a look that fails, and stops when told to', async () => {
    let looks = 0;
    await new Promise<void>(resolve => {
      repeatUntilDone(5, async () => {
        looks += 1;
        if (looks === 1) throw new Error('no answer');
        resolve();
        return true;
      });
    });
    expect(looks).toBe(2);
    let later = 0;
    const stop = repeatUntilDone(5, async () => {
      later += 1;
      return false;
    });
    await new Promise(done => setTimeout(done, 40));
    stop();
    const atStop = later;
    expect(atStop).toBeGreaterThan(1);
    await new Promise(done => setTimeout(done, 40));
    expect(later).toBe(atStop);
    // Stopped before its first look: there is none.
    let never = 0;
    repeatUntilDone(5, async () => { never += 1; return true; })();
    await new Promise(done => setTimeout(done, 30));
    expect(never).toBe(0);
  });

  test('start.ts waits for the server that way, and stops waiting when it stops', () => {
    const source = readFileSync('scripts/soldeck/start.ts', 'utf8');
    expect(source).toContain('stopAnnouncing = repeatUntilDone(');
    expect(source).toMatch(/stopping = true;\s+stopAnnouncing\(\);/);
    // No look on a fixed beat is left: that is what let two looks overlap.
    expect(source).not.toMatch(/setInterval\(\s*async/);
    // One look per run of the wait: the other call is the port check before anything starts.
    expect(source.match(/fetchHealth\(port, 2_000, env\)/g)).toHaveLength(1);
  });

  test('start.ts asks these functions, opens nothing by another road, and cannot fail on it', () => {
    const source = readFileSync('scripts/soldeck/start.ts', 'utf8');
    expect(source).toContain('shouldOpenBrowser({');
    expect(source).toContain('browserOpeningUnavailable(');
    expect(source).toContain('browserWasLinked(');
    expect(source.match(/openInBrowser\(/g)).toHaveLength(1);
    expect(source).not.toMatch(/\bexec(File)?\([^)]*(start|xdg-open|rundll32|open )/);
    // `openInBrowser` never throws and never rejects, so the start cannot fail because of the browser.
    expect(readFileSync('packages/core/src/local-access-open.ts', 'utf8')).not.toMatch(/\breject\(|\bthrow\b/);
  });
});
