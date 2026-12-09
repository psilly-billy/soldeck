import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { refusedCommand } from './process-guard';

describe('tests/process-guard.ts: tests never start the real gcloud or a browser', () => {
  it('refuses gcloud by name or path, alone or in a shell command line', () => {
    for (const file of ['gcloud', 'gcloud.cmd', String.raw`C:\Google\Cloud SDK\bin\gcloud.cmd`, String.raw`"C:\Program Files\gcloud.cmd"`,
      '/usr/bin/gcloud', 'gcloud auth application-default login']) {
      expect(refusedCommand(file, []), file).toMatch(/real gcloud/);
    }
  });

  it('refuses the programs that open a browser', () => {
    expect(refusedCommand(String.raw`C:\Windows\System32\rundll32.exe`, ['url.dll,FileProtocolHandler', 'http://x'])).toMatch(/browser/);
    expect(refusedCommand('xdg-open', ['http://x'])).toMatch(/browser/);
    expect(refusedCommand('open', ['http://x'])).toMatch(/browser/);
  });

  it('lets other programs run', () => {
    for (const file of ['node', 'tofu', 'git', 'taskkill', '/opt/gcloud-tools/node', 'opener', process.execPath]) {
      expect(refusedCommand(file, ['--version']), file).toBeNull();
    }
  });

  it('is installed for every way of starting a program, including ES module imports', () => {
    expect(() => spawn('gcloud', ['auth', 'list'])).toThrow(/real gcloud/);
    expect(() => spawnSync('gcloud.cmd', [])).toThrow(/real gcloud/);
    expect(() => execFile('gcloud', [])).toThrow(/real gcloud/);
    expect(spawnSync(process.execPath, ['-e', 'process.exit(0)']).status).toBe(0);
  });

  it('keeps promisify(execFile) resolving to { stdout, stderr }, and guarded', async () => {
    const run = promisify(execFile);
    await expect(run(process.execPath, ['-e', 'process.stdout.write("hi")'])).resolves.toMatchObject({ stdout: 'hi', stderr: '' });
    await expect(run('gcloud', ['auth', 'list'])).rejects.toThrow(/real gcloud/);
  });
});
