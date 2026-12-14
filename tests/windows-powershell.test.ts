import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import { openCommand } from '../packages/core/src/local-access-open';
import { windowsPowerShellEnvironment, windowsPowerShellProgram, windowsSystemRoot } from '../packages/core/src/windows-powershell';
import { windowsSystem32Program } from '../packages/core/src/windows-system-root.mjs';
import { systemPrivacyCommands, windowsOwnerSid } from '../scripts/soldeck/private-path';
import { stopProcessTree } from '../packages/gcp/src/process-tree';

const WINDOWS = String.raw`C:\Windows`;
const OWN_MODULES = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\Modules`;
// What a program started from PowerShell 7 inherits: PowerShell 7's own modules come first.
const FROM_PWSH = String.raw`C:\Users\me\Documents\PowerShell\Modules;C:\Program Files\PowerShell\Modules;C:\Program Files\PowerShell\7\Modules;C:\Program Files\WindowsPowerShell\Modules;C:\Windows\system32\WindowsPowerShell\v1.0\Modules`;

describe('Windows PowerShell gets only its own modules', () => {
  test('the PowerShell 7 module path is replaced, whatever the spelling of its name, and nothing else changes', () => {
    const env = windowsPowerShellEnvironment({ PSModulePath: FROM_PWSH, PSMODULEPATH: FROM_PWSH, Path: 'C:\bin', SystemRoot: WINDOWS }, WINDOWS);
    expect(env).toEqual({ PSModulePath: OWN_MODULES, Path: 'C:\bin', SystemRoot: WINDOWS });
    expect(windowsPowerShellEnvironment({ SystemRoot: String.raw`D:\Win` }).PSModulePath)
      .toBe(String.raw`D:\Win\System32\WindowsPowerShell\v1.0\Modules`);
    expect(windowsPowerShellProgram(WINDOWS)).toBe(String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
  });

  test('reading a path\'s owner starts powershell.exe with that environment; icacls and whoami keep theirs', async () => {
    const saved = { PSModulePath: process.env.PSModulePath, SystemRoot: process.env.SystemRoot };
    process.env.PSModulePath = FROM_PWSH;
    process.env.SystemRoot = WINDOWS;
    try {
      const run = vi.fn(async (_file: string, _args: string[], _env?: Record<string, string | undefined>) =>
        ({ ok: true, stdout: 'S-1-5-21-1-2-3-1001\r\n', stderr: '' }));
      const commands = systemPrivacyCommands('win32', run);
      expect(await windowsOwnerSid(String.raw`C:\soldeck\.env`, commands)).toBe('S-1-5-21-1-2-3-1001');
      const [file, , env] = run.mock.calls[0]!;
      expect(file).toBe(String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
      expect(env?.PSModulePath).toBe(OWN_MODULES);
      await commands.run('whoami', ['/user']);
      expect(run.mock.calls[1]).toEqual([String.raw`C:\Windows\System32\whoami.exe`, ['/user']]);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test('one rule finds the Windows folder for every program started from it', () => {
    expect(windowsSystemRoot({ SystemRoot: String.raw`D:\Windows` })).toBe(String.raw`D:\Windows`);
    // A copied environment keeps the spelling it was given; an empty value counts as missing.
    expect(windowsSystemRoot({ SYSTEMROOT: String.raw`D:\Windows` })).toBe(String.raw`D:\Windows`);
    expect(windowsSystemRoot({ SystemRoot: ' ', windir: String.raw`D:\Windows` })).toBe(String.raw`D:\Windows`);
    expect(windowsSystemRoot({})).toBe(WINDOWS);
    expect(windowsSystem32Program('taskkill', { windir: String.raw`D:\Windows` })).toBe(String.raw`D:\Windows\System32\taskkill.exe`);
    expect(openCommand('http://127.0.0.1:1/', { SYSTEMROOT: String.raw`D:\Windows` }, 'win32').file)
      .toBe(String.raw`D:\Windows\System32\rundll32.exe`);
  });

  test('no other file reads the Windows folder from the environment by a rule of its own', () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const own: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', '.next', 'dist', 'coverage'].includes(entry.name) || entry.name.startsWith('.')) continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.(ts|tsx|mjs|js)$/.test(entry.name) && !entry.name.endsWith('.d.mts')) {
          // A name in an allowlist of variables passed on is not a rule; reading its value is.
          if (/(env|process\.env)(\.|\[['"])(SystemRoot|SYSTEMROOT|windir|WINDIR)\b/.test(readFileSync(path, 'utf8'))) {
            own.push(relative(root, path).replaceAll('\\', '/'));
          }
        }
      }
    };
    for (const dir of ['apps', 'packages', 'scripts']) walk(join(root, dir));
    expect(own).toEqual([]);
  });

  test('stopping a process tree with PowerShell (taskkill failed) uses that environment too', () => {
    const run = vi.fn((file: string, _args: string[], _timeoutMs: number, _env?: Record<string, string | undefined>) =>
      ({ status: file.endsWith('taskkill.exe') ? null : 0 }));
    stopProcessTree({ pid: 4242, kill: vi.fn() }, 'win32', run, WINDOWS);
    const [file, , , env] = run.mock.calls[1]!;
    expect(file).toBe(String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
    expect(env?.PSModulePath).toBe(OWN_MODULES);
  });
});
