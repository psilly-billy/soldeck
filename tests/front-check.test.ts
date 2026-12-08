/**
 * The check in front of the whole web server (scripts/soldeck/front-check.mjs, apps/web/src/front-check.ts).
 *
 * The Next.js development server answers addresses of its own before the proxy runs, so the proxy
 * cannot ask them for the access key. These tests start a real server process that has no checks at
 * all, with the front check loaded the way `pnpm start` loads it, and show that nothing reaches the
 * server without passing "this computer, and this user".
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http, { type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { CHECKED_SERVER_EVENTS, frontCheck, refuseBeforeTheServer } from '../apps/web/src/front-check';
import {
  AuthConfigurationError, assertLocalOnlyConfiguration, forgetPrintedAccessLink, FRONT_CHECK_MARKER, frontCheckInPlace, ownOrigin,
} from '../apps/web/src/local-access';
import { hasSecurityHeaders } from '../apps/web/src/security-headers';
import { accessProof, newAccessProofChallenge, readOrCreateAccessKey, useAccessLinkTicket } from '../packages/core/src/local-access-key';
import { accessCookie, pretendFrontCheck } from './access-cookie';

const rootDir = join(__dirname, '..');
const preload = join(rootDir, 'scripts', 'soldeck', 'front-check.mjs');
const plainServer = join(rootDir, 'tests', 'fixtures', 'plain-web-server.mjs');

interface Started { child: ChildProcess; port: number; marker: boolean; output: () => string }

/** Starts the server without checks, with `preloadFile` loaded before it. */
function start(preloadFile: string | null, env: Record<string, string> = {}): Promise<Started> {
  return new Promise((resolve, reject) => {
    const args = [...(preloadFile ? ['--import', pathToFileURL(preloadFile).href] : []), plainServer];
    const child = spawn(process.execPath, args, {
      cwd: rootDir, env: { ...process.env, NODE_ENV: 'development', NODE_OPTIONS: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let text = '';
    const onData = (chunk: Buffer) => {
      text += chunk.toString();
      const line = text.split('\n').find(one => one.startsWith('{'));
      if (line) {
        const { port, marker } = JSON.parse(line) as { port: number; marker: boolean };
        resolve({ child, port, marker, output: () => text });
      }
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', (chunk: Buffer) => { text += chunk.toString(); });
    child.on('error', reject);
    child.on('exit', code => reject(new Error(`The server stopped (exit ${code}): ${text}`)));
  });
}

interface Answer { status: number; headers: IncomingHttpHeaders; body: string }
interface Call { path: string; method?: string; headers?: Record<string, string>; body?: string }

/** One request, sent exactly as written: the path is not tidied and the `Host` is what the test says. */
function send(port: number, call: Call): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port, path: call.path, method: call.method ?? 'GET', agent: false, setHost: false,
      headers: { Host: `127.0.0.1:${port}`, ...call.headers },
    });
    const collect = (response: IncomingMessage) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
      response.on('error', reject);
    };
    request.on('response', collect);
    request.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve({ status: response.statusCode ?? 0, headers: response.headers, body: '' });
    });
    request.on('connect', (response, socket) => {
      socket.destroy();
      resolve({ status: response.statusCode ?? 0, headers: response.headers, body: '' });
    });
    request.on('error', reject);
    request.end(call.body);
  });
}

const headersOf = (answer: Answer) => new Headers(Object.entries(answer.headers).flatMap(
  ([name, value]) => (Array.isArray(value) ? value : [value ?? '']).map(one => [name, one] as [string, string]),
));
const UPGRADE = { Connection: 'Upgrade', Upgrade: 'websocket' };

describe('a server process started with the front check', () => {
  let server: Started;
  let key: Record<string, string>;
  beforeAll(async () => {
    key = { Cookie: accessCookie() };
    server = await start(preload);
  }, 60_000);
  afterAll(() => {
    server?.child.removeAllListeners('exit');
    server?.child.kill();
  });

  test('the process is marked, so the app can tell the check is in place', () => {
    expect(server.marker).toBe(true);
  });

  test.each([
    ['a development address of Next.js', { path: '/__nextjs_server_status' }],
    ['the address that starts the debugger', { path: '/__nextjs_attach-nodejs-inspector', method: 'POST' }],
    ['the development tool address', { path: '/_next/mcp', method: 'POST', body: '{}' }],
    ['a page', { path: '/' }],
    ['a file of a page', { path: '/_next/static/chunks/main.js' }],
    ['an API address', { path: '/api/health' }],
    ['a HEAD request', { path: '/__nextjs_server_status', method: 'HEAD' }],
    ['an OPTIONS request', { path: '/__nextjs_server_status', method: 'OPTIONS' }],
    ['a method fetch would not send', { path: '/__nextjs_server_status', method: 'TRACE' }],
    ['a request with Expect: 100-continue', { path: '/__nextjs_restart_dev', method: 'POST', headers: { Expect: '100-continue' }, body: 'x' }],
    ['a wrong key', { path: '/__nextjs_server_status', headers: { Cookie: `soldeck_access=${'A'.repeat(43)}` } }],
  ] as [string, Call][])('without the access key %s is refused before the server sees it', async (_name, call) => {
    const answer = await send(server.port, call);
    expect(answer.status).toBe(401);
    expect(answer.body).not.toContain('reached');
    expect(hasSecurityHeaders(headersOf(answer))).toBe(true);
    expect(answer.headers['x-request-id']).toBeTruthy();
    expect(answer.headers['cache-control']).toBe('no-store');
    expect(answer.headers['set-cookie']).toBeUndefined();
    if (call.method === 'HEAD') expect(answer.body).toBe('');
  });

  test('the hot-reload websocket and CONNECT are refused without the key and never switched over', async () => {
    const upgrade = await send(server.port, { path: '/_next/hmr', headers: UPGRADE });
    expect(upgrade.status).toBe(401);
    expect(hasSecurityHeaders(headersOf(upgrade))).toBe(true);
    const connect = await send(server.port, { path: 'example.com:443', method: 'CONNECT' });
    expect(connect.status).not.toBe(200);
    expect([400, 401]).toContain(connect.status);
  });

  test('with the access key every one of them reaches the server', async () => {
    for (const call of [
      { path: '/__nextjs_server_status' }, { path: '/_next/mcp', method: 'POST', body: '{}' }, { path: '/' },
      { path: '/api/health' }, { path: '/__nextjs_server_status', method: 'TRACE' },
    ] as Call[]) {
      const answer = await send(server.port, { ...call, headers: key });
      expect(answer.status, call.path).toBe(200);
      expect(answer.body).toBe(`reached ${call.method ?? 'GET'} ${call.path}`);
    }
    expect((await send(server.port, { path: '/_next/hmr', headers: { ...UPGRADE, ...key } })).status).toBe(101);
    // A browser may send an old key and the current one together.
    const both = await send(server.port, { path: '/', headers: { Cookie: `soldeck_access=${'A'.repeat(43)}; ${key.Cookie}` } });
    expect(both.status).toBe(200);
  });

  test.each(['evil.example', 'evil.example:80', '127.0.0.1.evil.example', 'localhost.evil.example', '10.0.0.5:3000', 'a b'])(
    'a request under the Host %s is refused even with the key', async host => {
      for (const path of ['/__nextjs_server_status', '/', '/api/health', '/api/access?link=x']) {
        const answer = await send(server.port, { path, headers: { ...key, Host: host } });
        expect([400, 403], `${host} ${path}`).toContain(answer.status);
        expect(answer.body).not.toContain('reached');
      }
      const upgrade = await send(server.port, { path: '/_next/hmr', headers: { ...UPGRADE, ...key, Host: host } }).catch(() => null);
      expect(upgrade?.status).not.toBe(101);
    },
  );

  test('only the literal address of the one-time link passes without the key', async () => {
    for (const path of ['/api/access', '/api/access?link=abc']) {
      const answer = await send(server.port, { path });
      expect(answer.status, path).toBe(200);
      expect(answer.body).toBe(`reached GET ${path}`);
    }
    for (const path of [
      '/api/access/', '/api/accessx', '/api/access;x', '/api/access%3Flink=abc', '/API/ACCESS', '//api/access',
      '/x/../api/access', '/api/access/../../__nextjs_server_status', '/./api/access', '/api/access#x', '/api//access',
      '/api/access/..%2f..%2f__nextjs_server_status', '/%61pi/access',
    ]) {
      const answer = await send(server.port, { path });
      expect(answer.status, path).toBe(401);
      expect(answer.body).not.toContain('reached');
    }
  });

  test('an address that names another server is not served at all', async () => {
    for (const path of [`http://127.0.0.1:${server.port}/api/access`, 'http://evil.example/', '*']) {
      const answer = await send(server.port, { path, headers: key, method: path === '*' ? 'OPTIONS' : 'GET' });
      expect(answer.status, path).toBe(400);
      expect(answer.body).not.toContain('reached');
      expect(hasSecurityHeaders(headersOf(answer))).toBe(true);
    }
  });

  test('a page view without the key gets the "not linked" page, as from the proxy', async () => {
    const answer = await send(server.port, { path: '/settings?x=1', headers: { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
    expect(answer.status).toBe(401);
    expect(answer.headers['content-type']).toContain('text/html');
    expect(answer.body).toContain('This browser is not linked to Soldeck');
    expect(answer.body).toContain('href="/settings?x=1"');
    expect(answer.headers['content-security-policy']).toContain("default-src 'none'");
    expect(hasSecurityHeaders(headersOf(answer))).toBe(true);
  });

  test('an API address without the key gets the JSON answer with the code the pages look for', async () => {
    const answer = await send(server.port, { path: '/api/applications', method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
    expect(answer.status).toBe(401);
    expect(JSON.parse(answer.body)).toMatchObject({ code: 'access_link_required' });
  });
});

describe('a server process whose front check cannot load the checks', () => {
  let folder: string;
  let server: Started;
  beforeAll(async () => {
    // The same file in a place where the app's code is not next to it.
    folder = mkdtempSync(join(tmpdir(), 'soldeck-front-check-'));
    mkdirSync(join(folder, 'scripts', 'soldeck'), { recursive: true });
    copyFileSync(preload, join(folder, 'scripts', 'soldeck', 'front-check.mjs'));
    server = await start(join(folder, 'scripts', 'soldeck', 'front-check.mjs'));
  }, 60_000);
  afterAll(() => {
    server?.child.removeAllListeners('exit');
    server?.child.kill();
    rmSync(folder, { recursive: true, force: true });
  });

  test('refuses every request, with or without the key, and says why in the terminal', async () => {
    for (const headers of [{}, { Cookie: accessCookie() }] as Record<string, string>[]) {
      for (const path of ['/', '/api/access?link=abc', '/__nextjs_server_status']) {
        const answer = await send(server.port, { path, headers });
        expect(answer.status, path).toBe(503);
        expect(answer.body).not.toContain('reached');
        expect(hasSecurityHeaders(headersOf(answer))).toBe(true);
      }
      const upgrade = await send(server.port, { path: '/_next/hmr', headers: { ...UPGRADE, ...headers } }).catch(() => null);
      expect(upgrade?.status).not.toBe(101);
    }
    expect(server.output()).toContain('Soldeck could not load its request check');
    // Said once, not for every request.
    expect(server.output().split('Soldeck could not load its request check').length).toBe(2);
  });
});

describe('a server process started without the front check', () => {
  test('answers everything (which is why the app refuses to serve when the mark is missing)', async () => {
    const server = await start(null);
    try {
      expect(server.marker).toBe(false);
      expect((await send(server.port, { path: '/__nextjs_server_status' })).status).toBe(200);
    } finally {
      server.child.removeAllListeners('exit');
      server.child.kill();
    }
  }, 60_000);
});

describe('the app and the front check', () => {
  test('a development server without the front check serves nothing (503)', () => {
    expect(frontCheckInPlace()).toBe(false);
    expect(() => assertLocalOnlyConfiguration({ NODE_ENV: 'development' } as NodeJS.ProcessEnv)).toThrow(AuthConfigurationError);
    const message = { url: '/', method: 'GET', headers: { host: '127.0.0.1:3000', cookie: accessCookie() } } as unknown as IncomingMessage;
    expect(frontCheck(message, { NODE_ENV: 'development' } as NodeJS.ProcessEnv)?.status).toBe(503);
    const undo = pretendFrontCheck();
    try {
      expect(frontCheckInPlace()).toBe(true);
      expect(() => assertLocalOnlyConfiguration({ NODE_ENV: 'development' } as NodeJS.ProcessEnv)).not.toThrow();
      expect(frontCheck(message, { NODE_ENV: 'development' } as NodeJS.ProcessEnv)).toBeNull();
    } finally {
      undo();
    }
    expect(frontCheckInPlace()).toBe(false);
  });

  test('only the exact mark counts', () => {
    const holder = globalThis as unknown as Record<symbol, unknown>;
    for (const value of [1, 'true', {}, false]) {
      holder[FRONT_CHECK_MARKER] = value;
      expect(frontCheckInPlace()).toBe(false);
    }
    delete holder[FRONT_CHECK_MARKER];
  });

  test('the file loaded before Next.js checks the same server events as the app code', async () => {
    const source = spawnSync(process.execPath, ['--input-type=module', '-e',
      `const m = await import(${JSON.stringify(pathToFileURL(preload).href)}); console.log(JSON.stringify([...m.CHECKED_SERVER_EVENTS].sort()));`,
    ], { encoding: 'utf8' });
    expect(JSON.parse(source.stdout)).toEqual([...CHECKED_SERVER_EVENTS].sort());
    expect([...CHECKED_SERVER_EVENTS].sort()).toEqual(['checkContinue', 'checkExpectation', 'connect', 'request', 'upgrade']);
  });

  test('a request the check cannot read is refused, never passed on', () => {
    const ended: string[] = [];
    const response = {
      statusCode: 0, setHeader: () => undefined,
      end: () => { ended.push('ended'); }, destroy: () => { ended.push('destroyed'); },
    };
    // Headers the check cannot read: refused as a bad request.
    const unreadable = { url: '/', method: 'GET', get headers(): never { throw new Error('boom'); }, resume: () => undefined };
    expect(refuseBeforeTheServer('request', [unreadable, response])).toBe(true);
    // The check itself fails: refused, and said in the terminal.
    const failing = { get url(): never { throw new Error('boom'); }, method: 'GET', headers: {}, resume: () => undefined };
    const said: unknown[] = [];
    const quiet = console.error;
    console.error = (...parts: unknown[]) => { said.push(parts[0]); };
    try {
      expect(refuseBeforeTheServer('request', [failing, response])).toBe(true);
      expect(refuseBeforeTheServer('upgrade', [failing, { on: () => undefined, end: () => undefined, destroy: () => undefined }])).toBe(true);
    } finally {
      console.error = quiet;
    }
    expect(said).toEqual(['Soldeck could not check a request, so it was refused.', 'Soldeck could not check a request, so it was refused.']);
  });
});

describe('next-dev.mjs', () => {
  test('starts Next.js with the front check loaded into its process', () => {
    // A stand-in for the `next` program that reports how it was started.
    const app = mkdtempSync(join(tmpdir(), 'soldeck-next-dev-'));
    try {
      const bin = join(app, 'node_modules', 'next', 'dist', 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(app, 'package.json'), '{"name":"app","private":true}');
      writeFileSync(join(app, 'node_modules', 'next', 'package.json'), '{"name":"next","version":"0.0.0"}');
      writeFileSync(join(bin, 'next'),
        "console.log(JSON.stringify({ marker: globalThis[Symbol.for('soldeck.front-check')] === true, options: process.env.NODE_OPTIONS, args: process.argv.slice(2) }));\n");
      const run = spawnSync(process.execPath, [join(rootDir, 'scripts', 'soldeck', 'next-dev.mjs'), 'dev', '--port', '1'], {
        cwd: app, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '--no-warnings' },
      });
      expect(run.status, run.stderr).toBe(0);
      const report = JSON.parse(run.stdout.trim().split('\n').at(-1)!) as { marker: boolean; options: string; args: string[] };
      expect(report.marker).toBe(true);
      expect(report.options).toMatch(/^--no-warnings --import file:\/\/.*\/scripts\/soldeck\/front-check\.mjs$/);
      expect(report.args).toEqual(['dev', '--port', '1']);
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  }, 60_000);
});

/** A request written by hand, for what `http.request` will not send. Resolves with the whole answer as text. */
function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let answer = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(text));
    socket.on('data', chunk => { answer += chunk; });
    socket.on('close', () => resolve(answer));
    socket.on('error', reject);
    setTimeout(() => socket.destroy(), 3_000).unref();
  });
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const printedLinks = (text: string) => [...text.matchAll(/Open this link once to use Soldeck in this browser: (\S+)/g)].map(match => match[1]);
const PAGE_VIEW = { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };

describe('the front check: who is asking, and what it tells them', () => {
  let server: Started;
  let key: Record<string, string>;
  beforeAll(async () => {
    key = { Cookie: accessCookie() };
    server = await start(preload);
  }, 60_000);
  afterAll(() => {
    server?.child.removeAllListeners('exit');
    server?.child.kill();
  });

  test('it proves to a command-line tool that it holds the key, for the port it really listens on, without being sent the key', async () => {
    const challenge = newAccessProofChallenge();
    const secret = readOrCreateAccessKey();
    const answer = await send(server.port, { path: `/api/access?proof=${challenge}` });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ proof: accessProof(secret, challenge, server.port) });
    expect(answer.body).not.toContain(secret);
    expect(hasSecurityHeaders(headersOf(answer))).toBe(true);
    expect(answer.headers['cache-control']).toBe('no-store');
    // The port is the one the connection was accepted on, not one the caller names.
    const named = await send(server.port, { path: `/api/access?proof=${challenge}`, headers: { Host: '127.0.0.1:9' } });
    expect(JSON.parse(named.body)).toEqual({ proof: accessProof(secret, challenge, server.port) });
    expect(JSON.parse(named.body).proof).not.toBe(accessProof(secret, challenge, 9));
    // Never handed to the server behind the check.
    expect(answer.body).not.toContain('reached');
    for (const path of ['/api/access?proof=', '/api/access?proof=abc', `/api/access?proof=${challenge}x`, `/api/access?proof=${challenge}&x=1`, `/api/access?proof=${challenge.slice(1)}`]) {
      const refused = await send(server.port, { path });
      expect(refused.status, path).toBe(400);
      expect(refused.body).not.toContain('proof');
    }
    for (const method of ['POST', 'PUT', 'DELETE']) {
      expect((await send(server.port, { path: `/api/access?proof=${challenge}`, method })).status, method).toBe(401);
    }
    expect((await send(server.port, { path: `/api/access?proof=${challenge}`, headers: { Host: 'evil.example' } })).status).toBe(403);
  });

  test('the link address passes without the key only as a plain GET or HEAD request', async () => {
    expect((await send(server.port, { path: '/api/access?link=abc', method: 'HEAD' })).status).toBe(200);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE', 'PROPFIND']) {
      const answer = await send(server.port, { path: '/api/access?link=abc', method, ...(method === 'POST' ? { body: '{}' } : {}) });
      expect(answer.status, method).toBe(401);
      expect(answer.body).not.toContain('reached');
    }
    const upgrade = await send(server.port, { path: '/api/access?x', headers: UPGRADE });
    expect(upgrade.status).toBe(401);
    const asksToContinue = await send(server.port, { path: '/api/access?link=abc', method: 'POST', headers: { Expect: '100-continue' }, body: 'x' });
    expect(asksToContinue.status).toBe(401);
    // With the key each of them reaches the server.
    expect((await send(server.port, { path: '/api/access?link=abc', method: 'POST', headers: key, body: '{}' })).body).toBe('reached POST /api/access?link=abc');
    expect((await send(server.port, { path: '/api/access?x', headers: { ...UPGRADE, ...key } })).status).toBe(101);
  });

  test('a request without a Host is refused, with or without the key', async () => {
    for (const cookie of ['', `Cookie: ${key.Cookie}\r\n`]) {
      for (const path of ['/', '/api/access', '/api/access?link=abc', '/__nextjs_server_status']) {
        const answer = await raw(server.port, `GET ${path} HTTP/1.0\r\n${cookie}\r\n`);
        expect(answer, path).toMatch(/^HTTP\/1\.[01] 400 /);
        expect(answer).not.toContain('reached');
      }
    }
  });

  test.each([
    'evil.example@127.0.0.1', '127.0.0.1:1/x', '127.0.0.1?x', '127.0.0.1#x', '127.1', '2130706433', '0x7f.0.0.1', '017700000001',
    '[0:0:0:0:0:0:0:1]', 'LOCALHOST', 'http://127.0.0.1', 'localhost.', '0.0.0.0', '[::]', '127.0.0.1:0', '127.0.0.1:65536', '127.0.0.1:03000',
  ])('the Host %s, which only a URL parser would read as this computer, is refused even with the key', async host => {
    for (const path of ['/', '/api/health', '/__nextjs_server_status', '/api/access?link=abc']) {
      const answer = await send(server.port, { path, headers: { ...key, Host: host } });
      expect([400, 403], `${host} ${path}`).toContain(answer.status);
      expect(answer.body).not.toContain('reached');
    }
    const upgrade = await send(server.port, { path: '/_next/hmr', headers: { ...UPGRADE, ...key, Host: host } }).catch(() => null);
    expect(upgrade?.status).not.toBe(101);
  });

  test('the names a browser on this computer uses pass with the key', async () => {
    for (const host of ['127.0.0.1', `127.0.0.1:${server.port}`, 'localhost', `localhost:${server.port}`, '[::1]', `[::1]:${server.port}`]) {
      expect((await send(server.port, { path: '/', headers: { ...key, Host: host } })).status, host).toBe(200);
    }
  });

  test('a request another page started is refused even with the key, the development addresses and the websocket included', async () => {
    const own = `http://127.0.0.1:${server.port}`;
    for (const from of [
      { 'Sec-Fetch-Site': 'same-site' }, { 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'http://127.0.0.1:9999' }, { Origin: `http://localhost:${server.port}` },
      { Origin: 'https://attacker.example' }, { Origin: 'null' }, { Origin: own, 'Sec-Fetch-Site': 'same-site' },
    ] as Record<string, string>[]) {
      for (const call of [
        { path: '/__nextjs_attach-nodejs-inspector', method: 'POST' }, { path: '/_next/mcp', method: 'POST', body: '{}' },
        { path: '/__nextjs_server_status' }, { path: '/api/health' }, { path: '/_next/static/chunks/main.js' },
      ] as Call[]) {
        const answer = await send(server.port, { ...call, headers: { ...key, ...from } });
        expect(answer.status, `${call.path} ${JSON.stringify(from)}`).toBe(403);
        expect(answer.body).not.toContain('reached');
        expect(hasSecurityHeaders(headersOf(answer))).toBe(true);
      }
      const upgrade = await send(server.port, { path: '/_next/hmr', headers: { ...UPGRADE, ...key, ...from } });
      expect(upgrade.status, JSON.stringify(from)).toBe(403);
    }
    // What Soldeck's own pages send passes.
    for (const from of [{ 'Sec-Fetch-Site': 'same-origin' }, { 'Sec-Fetch-Site': 'none' }, { Origin: own }, { Origin: own, 'Sec-Fetch-Site': 'same-origin' }] as Record<string, string>[]) {
      expect((await send(server.port, { path: '/_next/mcp', method: 'POST', body: '{}', headers: { ...key, ...from } })).status, JSON.stringify(from)).toBe(200);
      expect((await send(server.port, { path: '/_next/hmr', headers: { ...UPGRADE, ...key, ...from } })).status).toBe(101);
    }
  });

  test('a page view another page started gets the "not linked" page with its Continue link, and no new link in the terminal', async () => {
    const before = printedLinks(server.output()).length;
    const answer = await send(server.port, { path: '/settings?x=1', headers: { ...key, ...PAGE_VIEW, 'Sec-Fetch-Site': 'same-site' } });
    expect(answer.status).toBe(401);
    expect(answer.body).toContain('href="/settings?x=1"');
    expect(answer.body).not.toContain('reached');
    await wait(300);
    expect(printedLinks(server.output())).toHaveLength(before);
  });

  test('the link it prints names its own address, whatever Host the caller sent, and nothing else of the caller\'s', async () => {
    // Use up whatever link is outstanding, so that the next refused page view prints one.
    await send(server.port, { path: '/', headers: PAGE_VIEW });
    await wait(300);
    for (const link of printedLinks(server.output())) useAccessLinkTicket(new URL(link).searchParams.get('link') ?? '');
    const before = printedLinks(server.output()).length;
    await send(server.port, { path: '/', headers: { ...PAGE_VIEW, Host: '127.0.0.1:9' } });
    for (let tries = 0; tries < 20 && printedLinks(server.output()).length === before; tries++) await wait(100);
    const links = printedLinks(server.output());
    expect(links.length).toBe(before + 1);
    for (const link of links) expect(link).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${server.port}/api/access\\?link=[A-Za-z0-9_-]{43}$`));
    expect(server.output()).not.toContain('127.0.0.1:9/');
    // The printed link is a real one.
    expect(useAccessLinkTicket(new URL(links.at(-1)!).searchParams.get('link')!)).toBe(true);
  });
});

describe('a server process that cannot read the access key', () => {
  let server: Started;
  // A folder that cannot exist: its parent is a file.
  const folder = join(preload, 'no-such-folder');
  beforeAll(async () => {
    server = await start(preload, { SOLDECK_ACCESS_DIR: folder });
  }, 60_000);
  afterAll(() => {
    server?.child.removeAllListeners('exit');
    server?.child.kill();
  });

  test('refuses everything with 503, tells the caller nothing about the folder, and says why in the terminal once', async () => {
    for (const call of [
      { path: '/' }, { path: '/', headers: PAGE_VIEW }, { path: '/api/health' }, { path: '/api/health', headers: { Cookie: accessCookie() } },
      { path: `/api/access?proof=${newAccessProofChallenge()}` },
    ] as Call[]) {
      const answer = await send(server.port, call);
      expect(answer.status, call.path).toBe(503);
      expect(answer.body).not.toContain('no-such-folder');
      expect(answer.body).not.toContain('front-check.mjs');
      expect(answer.body).toContain('The terminal where Soldeck runs says why.');
      expect(hasSecurityHeaders(headersOf(answer))).toBe(true);
    }
    expect((await send(server.port, { path: '/_next/hmr', headers: UPGRADE })).status).toBe(503);
    await wait(300);
    expect(server.output()).toContain('no-such-folder');
    expect(server.output().split('Until this is fixed Soldeck refuses every request.').length).toBe(2);
  });
});

describe('the front check, called as a function', () => {
  const PORT = 4321;
  const message = (url: string, options: { method?: string; headers?: Record<string, string>; port?: number; address?: string } = {}) => ({
    url, method: options.method ?? 'GET', headers: { host: `127.0.0.1:${PORT}`, ...options.headers },
    socket: { localPort: options.port ?? PORT, localAddress: options.address ?? '127.0.0.1' }, resume: () => undefined,
  }) as unknown as IncomingMessage;

  test('the proof names the port the connection was accepted on, never the one in the Host', async () => {
    const challenge = newAccessProofChallenge();
    const secret = readOrCreateAccessKey();
    const answer = frontCheck(message(`/api/access?proof=${challenge}`, { headers: { host: '127.0.0.1:9' } }));
    expect(answer?.status).toBe(200);
    expect(await answer!.json()).toEqual({ proof: accessProof(secret, challenge, PORT) });
    const elsewhere = frontCheck(message(`/api/access?proof=${challenge}`, { port: 5555 }));
    expect(await elsewhere!.json()).toEqual({ proof: accessProof(secret, challenge, 5555) });
    // No port known for the connection: no proof.
    const unknown = { ...message(`/api/access?proof=${challenge}`), socket: {} } as unknown as IncomingMessage;
    expect(frontCheck(unknown)?.status).toBe(400);
  });

  test('only a challenge of the right shape is answered, and only a GET request', async () => {
    const challenge = newAccessProofChallenge();
    for (const wrong of ['', 'abc', `${challenge}x`, challenge.slice(1), `${challenge}&x=1`, `${challenge.slice(0, -1)}!`]) {
      const answer = frontCheck(message(`/api/access?proof=${wrong}`));
      expect(answer?.status, wrong).toBe(400);
      expect(await answer!.text()).not.toContain('proof');
    }
    // HEAD is let through to the link address (no proof is made); other methods need the key.
    expect(frontCheck(message(`/api/access?proof=${challenge}`, { method: 'HEAD' }))).toBeNull();
    expect(frontCheck(message(`/api/access?proof=${challenge}`, { method: 'POST' }))?.status).toBe(401);
  });

  test('the link address needs no key only as a plain request: not as an upgrade, not when asked to continue', () => {
    expect(frontCheck(message('/api/access?link=x'))).toBeNull();
    expect(frontCheck(message('/api/access?link=x'), process.env, 'request')).toBeNull();
    for (const event of ['upgrade', 'connect', 'checkContinue', 'checkExpectation']) {
      expect(frontCheck(message('/api/access?link=x'), process.env, event)?.status, event).toBe(401);
      expect(frontCheck(message('/api/access?link=x', { headers: { cookie: accessCookie() } }), process.env, event), event).toBeNull();
    }
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'TRACE']) {
      expect(frontCheck(message('/api/access?link=x', { method }))?.status, method).toBe(401);
    }
  });

  test('a request without a Host is refused, with or without the key', () => {
    for (const cookie of [undefined, accessCookie()]) {
      const bare = { url: '/', method: 'GET', headers: cookie ? { cookie } : {}, socket: { localPort: PORT, localAddress: '127.0.0.1' } } as unknown as IncomingMessage;
      expect(frontCheck(bare)?.status).toBe(400);
      expect(frontCheck({ ...bare, url: '/api/access?link=x' } as unknown as IncomingMessage)?.status).toBe(400);
    }
  });

  test('every checked request tells the app where the server listens, for the link it prints', () => {
    forgetPrintedAccessLink();
    expect(ownOrigin()).toBeNull();
    const response = { statusCode: 0, setHeader: () => undefined, end: () => undefined, destroy: () => undefined };
    // The caller names another port in its Host; the connection says where it really arrived.
    refuseBeforeTheServer('request', [message('/', { headers: { host: '127.0.0.1:9' }, port: 3120 }), response]);
    expect(ownOrigin()).toBe('http://127.0.0.1:3120');
    refuseBeforeTheServer('upgrade', [message('/_next/hmr', { port: 3121 }), { on: () => undefined, end: () => undefined, destroy: () => undefined }]);
    expect(ownOrigin()).toBe('http://127.0.0.1:3121');
    forgetPrintedAccessLink();
  });

  test('the check before the server is told which kind of request it is: an upgrade to the link address needs the key', () => {
    const sent: string[] = [];
    const socket = () => ({ on: () => undefined, end: (text?: unknown) => { sent.push(String(text ?? '')); }, destroy: () => undefined });
    const response = { statusCode: 0, setHeader: () => undefined, end: () => undefined, destroy: () => undefined };
    // A plain request for the link address goes on to the app; the same address as an upgrade does not.
    expect(refuseBeforeTheServer('request', [message('/api/access?link=x'), response])).toBe(false);
    for (const event of ['upgrade', 'connect']) {
      sent.length = 0;
      expect(refuseBeforeTheServer(event, [message('/api/access?link=x'), socket()]), event).toBe(true);
      expect(sent.join(''), event).toMatch(/^HTTP\/1\.1 401 /);
      expect(refuseBeforeTheServer(event, [message('/api/access?link=x', { headers: { cookie: accessCookie() } }), socket()]), event).toBe(false);
    }
    forgetPrintedAccessLink();
  });
});
