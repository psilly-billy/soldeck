import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import * as http from 'node:http';
import { get as httpsGet, request as httpsRequest } from 'node:https';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { refusedCommand, refusedRequest } from './process-guard';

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

  it('refuses the AI agent tools Soldeck can set up, so a test never changes the developer\'s own tool settings', () => {
    for (const file of ['claude', 'claude.cmd', String.raw`C:\Users\me\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`,
      'codex', String.raw`C:\Programs\OpenAI\Codex\bin\codex.exe`, '/usr/local/bin/codex', 'agy', String.raw`C:\Users\me\AppData\Local\agy\bin\agy.exe`]) {
      expect(refusedCommand(file, ['mcp', 'list']), file).toMatch(/AI agent tool/);
    }
    expect(refusedCommand(process.execPath, [String.raw`C:\npm\node_modules\@openai\codex\bin\codex.js`, 'mcp', 'list'])).toMatch(/AI agent tool/);
    expect(refusedCommand(process.execPath, ['scripts/claude-notes.js'])).toBeNull();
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

describe('tests/process-guard.ts: tests never send a request to Google', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('refuses Google hosts and lets local and other hosts through', () => {
    for (const target of ['https://storage.googleapis.com/storage/v1/b/x', 'https://oauth2.googleapis.com/token', 'https://www.google.com/',
      'https://ACCOUNTS.GOOGLE.COM./o/oauth2', new URL('https://run.googleapis.com/v2'), { hostname: 'sqladmin.googleapis.com' },
      { host: 'storage.googleapis.com:443' }, new Request('https://cloudresourcemanager.googleapis.com/v3/projects')]) {
      expect(refusedRequest(target), String(target)).toMatch(/request to Google/);
    }
    for (const target of ['http://127.0.0.1:4443/storage/v1/b/x', 'http://localhost:9/', 'https://example.com/', 'https://notgoogle.com/',
      'https://googleapis.com.example.net/', { hostname: '127.0.0.1', port: 1 }, 'not a url']) {
      expect(refusedRequest(target), String(target)).toBeNull();
    }
  });

  // Each call below would fail without sending anything also without the guard (an aborted signal,
  // a request that is never ended), so proving the guard never sends a request to Google.
  it('is installed on the global fetch', async () => {
    const call = () => fetch('https://storage.googleapis.com/storage/v1/b/records/o', { signal: AbortSignal.abort() });
    await expect((async () => call())()).rejects.toThrow(/A test tried to send a request to Google \(storage\.googleapis\.com\)/);
  });

  it('is installed on node:http and node:https, including ES module imports', () => {
    const attempt = (start: () => http.ClientRequest) => () => {
      const request = start();
      request.on('error', () => {});
      request.destroy();
    };
    expect(attempt(() => httpsRequest('https://oauth2.googleapis.com/token', { method: 'POST' }))).toThrow(/request to Google \(oauth2\.googleapis\.com\)/);
    expect(attempt(() => httpsGet({ hostname: 'www.google.com', path: '/' }))).toThrow(/request to Google \(www\.google\.com\)/);
    expect(attempt(() => http.request({ host: 'metadata.google.com:80', path: '/' }))).toThrow(/request to Google/);
    expect(attempt(() => http.get('http://storage.googleapis.com/'))).toThrow(/request to Google/);
  });

  it('lets requests to a local server through', async () => {
    const server = createServer((_request, response) => response.end('local'));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as { port: number };
      await expect((await fetch(`http://127.0.0.1:${port}/storage/v1/b/x`)).text()).resolves.toBe('local');
      const body = await new Promise<string>((resolve, reject) => {
        http.get(`http://localhost:${port}/`, response => {
          let text = '';
          response.on('data', chunk => { text += chunk; }).on('end', () => resolve(text));
        }).on('error', reject);
      });
      expect(body).toBe('local');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('keeps working for a test that stubs fetch itself', async () => {
    const stub = vi.fn(async () => new Response('stubbed'));
    vi.stubGlobal('fetch', stub);
    await expect((await fetch('https://storage.googleapis.com/storage/v1/b/x')).text()).resolves.toBe('stubbed');
    expect(stub).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('spied'));
    try {
      await expect((await fetch('https://run.googleapis.com/v2/x')).text()).resolves.toBe('spied');
    } finally {
      spy.mockRestore();
    }
    await expect((async () => fetch('https://run.googleapis.com/v2/x', { signal: AbortSignal.abort() }))()).rejects.toThrow(/request to Google/);
  });
});
