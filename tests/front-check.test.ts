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
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { ACCESS_FORM_LIMIT_BYTES } from '../apps/web/src/access-address';
import { CHECKED_SERVER_EVENTS, frontCheck, refuseBeforeTheServer, setPeerLookupForTests } from '../apps/web/src/front-check';
import {
  AuthConfigurationError, assertLocalOnlyConfiguration, forgetPrintedAccessLink, FRONT_CHECK_MARKER, frontCheckInPlace, ownOrigin,
} from '../apps/web/src/local-access';
import { hasSecurityHeaders } from '../apps/web/src/security-headers';
import {
  accessConnectionName, accessProof, createAccessLinkTicket, newAccessProofChallenge, readOrCreateAccessKey, redeemAccessLinkTicket,
} from '../packages/core/src/local-access-key';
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
      // No test server may open a real browser.
      cwd: rootDir, env: { ...process.env, NODE_ENV: 'development', NODE_OPTIONS: '', SOLDECK_OPEN_BROWSER: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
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

interface Answer { status: number; headers: IncomingHttpHeaders; body: string; /** The connection the request went over, as the server names it. */ connection: string }
interface Call { path: string; method?: string; headers?: Record<string, string>; body?: string }

/** One request, sent exactly as written: the path is not tidied and the `Host` is what the test says. */
function send(port: number, call: Call): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port, path: call.path, method: call.method ?? 'GET', agent: false, setHost: false,
      headers: { Host: `127.0.0.1:${port}`, ...call.headers },
    });
    const nameOf = (socket: net.Socket) => accessConnectionName({
      serverAddress: socket.remoteAddress, serverPort: socket.remotePort, clientAddress: socket.localAddress, clientPort: socket.localPort,
    }) ?? '';
    const collect = (response: IncomingMessage) => {
      const connection = nameOf(response.socket);
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body, connection }));
      response.on('error', reject);
    };
    request.on('response', collect);
    request.on('upgrade', (response, socket) => {
      const connection = nameOf(socket as net.Socket);
      socket.destroy();
      resolve({ status: response.statusCode ?? 0, headers: response.headers, body: '', connection });
    });
    request.on('connect', (response, socket) => {
      const connection = nameOf(socket as net.Socket);
      socket.destroy();
      resolve({ status: response.statusCode ?? 0, headers: response.headers, body: '', connection });
    });
    request.on('error', reject);
    request.end(call.body);
  });
}

const headersOf = (answer: Answer) => new Headers(Object.entries(answer.headers).flatMap(
  ([name, value]) => (Array.isArray(value) ? value : [value ?? '']).map(one => [name, one] as [string, string]),
));
const UPGRADE = { Connection: 'Upgrade', Upgrade: 'websocket' };
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
/** What a browser sends with a request a script of Soldeck's own page makes: the only caller of the development server's own addresses. */
const OWN_SCRIPT = { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' };
/** The front check's answer when it is one it gives at once (everything but a posted form). */
const checked = (...args: Parameters<typeof frontCheck>) => frontCheck(...args) as Response | null;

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
    ['a development address of Next.js', { path: '/__nextjs_server_status', headers: OWN_SCRIPT }],
    ['the development tool address', { path: '/_next/mcp', method: 'POST', body: '{}', headers: OWN_SCRIPT }],
    ['a page', { path: '/' }],
    ['a file of a page', { path: '/_next/static/chunks/main.js' }],
    ['an API address', { path: '/api/health' }],
    ['a HEAD request', { path: '/__nextjs_server_status', method: 'HEAD', headers: OWN_SCRIPT }],
    ['an OPTIONS request', { path: '/__nextjs_server_status', method: 'OPTIONS', headers: OWN_SCRIPT }],
    ['a method fetch would not send', { path: '/__nextjs_server_status', method: 'TRACE', headers: OWN_SCRIPT }],
    ['a request with Expect: 100-continue', { path: '/__nextjs_restart_dev', method: 'POST', headers: { ...OWN_SCRIPT, Expect: '100-continue' }, body: 'x' }],
    ['a wrong key', { path: '/__nextjs_server_status', headers: { ...OWN_SCRIPT, Cookie: `soldeck_access=${'A'.repeat(43)}` } }],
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
    const upgrade = await send(server.port, { path: '/_next/hmr', headers: { ...UPGRADE, Origin: `http://127.0.0.1:${server.port}` } });
    expect(upgrade.status).toBe(401);
    expect(hasSecurityHeaders(headersOf(upgrade))).toBe(true);
    const connect = await send(server.port, { path: 'example.com:443', method: 'CONNECT' });
    expect(connect.status).not.toBe(200);
    expect([400, 401]).toContain(connect.status);
  });

  test('with the access key every one of them reaches the server', async () => {
    for (const call of [
      { path: '/__nextjs_server_status', headers: OWN_SCRIPT }, { path: '/_next/mcp', method: 'POST', body: '{}', headers: OWN_SCRIPT }, { path: '/' },
      { path: '/api/health' }, { path: '/__nextjs_server_status', method: 'TRACE', headers: OWN_SCRIPT }, { path: '/_next/static/chunks/main.js' },
    ] as Call[]) {
      const answer = await send(server.port, { ...call, headers: { ...call.headers, ...key } });
      expect(answer.status, call.path).toBe(200);
      expect(answer.body).toBe(`reached ${call.method ?? 'GET'} ${call.path}`);
    }
    expect((await send(server.port, { path: '/_next/hmr', headers: { ...UPGRADE, ...key, Origin: `http://127.0.0.1:${server.port}` } })).status).toBe(101);
    // A browser may send an old key and the current one together.
    const both = await send(server.port, { path: '/', headers: { Cookie: `soldeck_access=${'A'.repeat(43)}; ${key.Cookie}` } });
    expect(both.status).toBe(200);
  });

  test('with the key a page view still never reaches an address the development server keeps for itself: not typed, not from a link anywhere, not through "Continue"', async () => {
    const view = { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
    for (const path of [
      '/__nextjs_attach-nodejs-inspector', '/__nextjs_launch-editor?isAppRelativePath=1&file=page.tsx', '/__nextjs_server_status', '/_next/mcp',
      '/__nextjs_something_new', '/_next/something-new', '/x/../__nextjs_attach-nodejs-inspector', '/%5f%5fnextjs_attach-nodejs-inspector',
      '//__nextjs_attach-nodejs-inspector', '/_next/static/../../__nextjs_launch-editor',
    ]) {
      for (const site of ['none', 'same-origin', 'cross-site']) {
        const answer = await send(server.port, { path, headers: { ...key, ...view, 'Sec-Fetch-Site': site } });
        expect(answer.status, `${path} ${site}`).toBe(403);
        expect(answer.body, path).not.toContain('reached');
        // No page with a link to follow there, either.
        expect(answer.body, path).not.toContain('Continue');
        expect(hasSecurityHeaders(headersOf(answer))).toBe(true);
      }
      // A program that holds the key and is no page of Soldeck: the same.
      expect((await send(server.port, { path, headers: key })).status, path).toBe(403);
    }
    // The two helpers that start something are off for everybody, a script of Soldeck's own page included.
    for (const path of ['/__nextjs_attach-nodejs-inspector', '/__nextjs_launch-editor?file=x']) {
      for (const method of ['GET', 'POST']) {
        const answer = await send(server.port, { path, method, headers: { ...key, ...OWN_SCRIPT } });
        expect(answer.status, `${method} ${path}`).toBe(403);
        expect(answer.body).toContain('SOLDECK_DEV_TOOLS=1');
        expect(answer.body).not.toContain('reached');
      }
    }
    // The hot-reload socket opens for Soldeck's own page only.
    expect((await send(server.port, { path: '/_next/hmr', headers: { ...UPGRADE, ...key } })).status).toBe(403);
    expect((await send(server.port, { path: '/_next/hmr', headers: { ...UPGRADE, ...key, 'Sec-Fetch-Site': 'none' } })).status).toBe(403);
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

  test('only the literal access address is answered without the key, by the check itself: the server behind it never sees it', async () => {
    // A link that is not good sends the browser to the page's own address: no page is shown where a link is.
    const notOne = await send(server.port, { path: '/api/access?link=abc' });
    expect(notOne.status).toBe(303);
    expect(notOne.headers.location).toBe('/api/access?notice=used');
    expect(notOne.body).not.toContain('reached');
    for (const path of ['/api/access', notOne.headers.location!, '/api/access?x=1', '/api/access?next=%2Fsettings']) {
      const answer = await send(server.port, { path });
      // The page, not the refusal every other address gets.
      expect(answer.status, path).toBe(401);
      expect(answer.headers['content-type'], path).toContain('text/html');
      expect(answer.body).toContain('Link this browser to Soldeck');
      expect(answer.body).not.toContain('reached');
      expect(hasSecurityHeaders(headersOf(answer))).toBe(true);
      // With the key too: it is sent on, and the server behind the check is not asked.
      const linked = await send(server.port, { path, headers: key });
      expect(linked.status, path).toBe(303);
      expect(linked.headers.location).toBe(path.includes('next=') ? '/settings' : '/');
      expect(linked.body).not.toContain('reached');
    }
    for (const path of [
      '/api/access/', '/api/accessx', '/api/access;x', '/api/access%3Flink=abc', '/API/ACCESS', '//api/access',
      '/x/../api/access', '/api/access/../../__nextjs_server_status', '/./api/access', '/api/access#x', '/api//access',
      '/api/access/..%2f..%2f__nextjs_server_status', '/%61pi/access',
    ]) {
      const answer = await send(server.port, { path });
      expect(answer.body, path).not.toContain('reached');
      // A spelling that leads to an address of the development server's own is refused as one.
      if (path.includes('__nextjs')) {
        expect(answer.status, path).toBe(403);
        continue;
      }
      expect(answer.status, path).toBe(401);
      expect(JSON.parse(answer.body), path).toMatchObject({ code: 'access_link_required' });
    }
  });

  test('a form posted to the access address is answered by the check too, and is read only up to its limit', async () => {
    // The button: this server may open no browser (the tests switch that off), and it says so. Nothing of a link comes back.
    const pressed = await send(server.port, { path: '/api/access', method: 'POST', headers: FORM, body: 'do=open&next=%2Fsettings' });
    expect(pressed.status).toBe(303);
    expect(pressed.headers.location).toBe('/api/access?notice=unavailable&next=%2Fsettings');
    expect(pressed.headers['set-cookie']).toBeUndefined();
    expect(`${pressed.body}${JSON.stringify(pressed.headers)}`).not.toMatch(/link=|[A-Za-z0-9_-]{43}/);
    const page = await send(server.port, { path: pressed.headers.location! });
    expect(page.body).toContain('Soldeck could not open a browser on this computer.');
    // The field: a link from the terminal links this browser and sends it on.
    const { ticket } = createAccessLinkTicket();
    const pasted = await send(server.port, {
      path: '/api/access', method: 'POST', headers: FORM,
      body: `do=link&next=%2Fsettings&link=${encodeURIComponent(`http://127.0.0.1:${server.port}/api/access?link=${ticket}`)}`,
    });
    expect(pasted.status).toBe(303);
    expect(pasted.headers.location).toBe('/settings');
    // Named for the port the browser opened, so a Soldeck on another port keeps a cookie of its own.
    expect(pasted.headers['set-cookie']).toEqual([expect.stringMatching(new RegExp(`^soldeck_access_${server.port}=[A-Za-z0-9_-]{43}; Path=/; HttpOnly; SameSite=Strict`))]);
    expect(pasted.headers['set-cookie']![0]).toContain(`=${readOrCreateAccessKey()};`);
    // A second time the link is used up.
    const again = await send(server.port, { path: '/api/access', method: 'POST', headers: FORM, body: `do=link&link=${ticket}` });
    expect(again.status).toBe(303);
    expect(again.headers.location).toBe('/api/access?notice=used');
    expect(again.headers['set-cookie']).toBeUndefined();
    // Anything else is not a form of the page.
    for (const body of ['', 'do=other', '{"do":"open"}']) {
      const answer = await send(server.port, { path: '/api/access', method: 'POST', headers: FORM, body });
      expect(answer.status, body).toBe(400);
      expect(answer.body).not.toContain('reached');
    }
    const large = await send(server.port, { path: '/api/access', method: 'POST', headers: FORM, body: `do=link&link=${'a'.repeat(ACCESS_FORM_LIMIT_BYTES)}` });
    expect(large.status).toBe(413);
    expect(large.headers.connection).toBe('close');
    // Sent without a length, in pieces: still read no further than the limit.
    const endless = await raw(server.port, [
      'POST /api/access HTTP/1.1', `Host: 127.0.0.1:${server.port}`, 'Content-Type: application/x-www-form-urlencoded', 'Transfer-Encoding: chunked', '',
      ...Array.from({ length: 3 }, () => `1000\r\n${'a'.repeat(4096)}`), '',
    ].join('\r\n'));
    expect(endless).toMatch(/^HTTP\/1\.1 413 /);
  });

  test('an address that names another server is not served at all', async () => {
    for (const path of [`http://127.0.0.1:${server.port}/api/access`, 'http://evil.example/', '*']) {
      const answer = await send(server.port, { path, headers: key, method: path === '*' ? 'OPTIONS' : 'GET' });
      expect(answer.status, path).toBe(400);
      expect(answer.body).not.toContain('reached');
      expect(hasSecurityHeaders(headersOf(answer))).toBe(true);
    }
  });

  test('a page view without the key gets the "link this browser" page, which remembers where the browser was going', async () => {
    const answer = await send(server.port, { path: '/settings?x=1', headers: { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
    expect(answer.status).toBe(401);
    expect(answer.headers['content-type']).toContain('text/html');
    expect(answer.body).toContain('<h1>Link this browser to Soldeck</h1>');
    expect(answer.body).toContain('This browser is not linked yet.');
    expect(answer.body.split('name="next" value="/settings?x=1"')).toHaveLength(2);
    expect(answer.body).toContain('<code>pnpm access-link</code>');
    // This server may open no browser, so the page offers no button that would do nothing.
    expect(answer.body).not.toContain('value="open"');
    expect(answer.headers['content-security-policy']).toContain("default-src 'none'");
    expect(answer.headers['content-security-policy']).toContain("form-action 'self'");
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
    expect(checked(message, { NODE_ENV: 'development' } as NodeJS.ProcessEnv)?.status).toBe(503);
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

  test('what the check writes when it fails holds nothing of the address, which can hold a one-time link', () => {
    const ticket = 'T'.repeat(43);
    let invalid: unknown;
    try {
      new URL(`http://[not-an-address]/api/access?link=${ticket}`);
    } catch (error) {
      invalid = error;
    }
    // Node keeps the whole address on this error, so writing the error as it is would write the link.
    expect(inspect(invalid)).toContain(ticket);
    const failing = { get url(): never { throw invalid; }, method: 'GET', headers: {}, resume: () => undefined };
    const response = { statusCode: 0, setHeader: () => undefined, end: () => undefined, destroy: () => undefined };
    const said: string[] = [];
    const quiet = console.error;
    console.error = (...parts: unknown[]) => { said.push(parts.map(part => inspect(part)).join(' ')); };
    try {
      expect(refuseBeforeTheServer('request', [failing, response])).toBe(true);
    } finally {
      console.error = quiet;
    }
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('Soldeck could not check a request');
    expect(said[0]).toContain('Invalid URL');
    expect(said[0]).not.toContain(ticket);
  });
});

describe('next-dev.mjs', () => {
  /** Runs next-dev.mjs with a stand-in for the `next` program that reports how it was started. */
  function runWrapper(args: string[], env: Record<string, string | undefined> = {}) {
    // Neither setting comes from the environment the tests run in; `undefined` leaves a setting out.
    const childEnv = {} as NodeJS.ProcessEnv;
    for (const [name, value] of Object.entries({ ...process.env, NODE_OPTIONS: '--no-warnings', ...env })) {
      if (value !== undefined && name !== 'SOLDECK_LOCAL_BIND_ADDRESS' && name !== 'NEXT_TELEMETRY_DISABLED' && name !== 'VITEST') childEnv[name] = value;
    }
    for (const name of ['SOLDECK_LOCAL_BIND_ADDRESS', 'NEXT_TELEMETRY_DISABLED', 'VITEST']) if (env[name] !== undefined) childEnv[name] = env[name]!;
    const app = mkdtempSync(join(tmpdir(), 'soldeck-next-dev-'));
    try {
      const bin = join(app, 'node_modules', 'next', 'dist', 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(app, 'package.json'), '{"name":"app","private":true}');
      writeFileSync(join(app, 'node_modules', 'next', 'package.json'), '{"name":"next","version":"0.0.0"}');
      writeFileSync(join(bin, 'next'), "console.log(JSON.stringify({ marker: globalThis[Symbol.for('soldeck.front-check')] === true, "
        + 'options: process.env.NODE_OPTIONS, args: process.argv.slice(2), bind: process.env.SOLDECK_LOCAL_BIND_ADDRESS ?? null, '
        + 'telemetry: process.env.NEXT_TELEMETRY_DISABLED ?? null }));' + String.fromCharCode(10));
      const run = spawnSync(process.execPath, [join(rootDir, 'scripts', 'soldeck', 'next-dev.mjs'), ...args], {
        cwd: app, encoding: 'utf8', env: childEnv,
      });
      const last = run.stdout.trim().split(String.fromCharCode(10)).at(-1);
      const report = run.status === 0 && last ? JSON.parse(last) as { marker: boolean; options: string; args: string[]; bind: string | null; telemetry: string | null } : null;
      return { status: run.status, stderr: run.stderr, report };
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  }

  test.each(['start', 'dev'])('`%s` starts Next.js on 127.0.0.1 with the front check loaded into its process', command => {
    const { status, stderr, report } = runWrapper([command, '--port', '1'], {});
    expect(status, stderr).toBe(0);
    expect(report!.marker).toBe(true);
    expect(report!.options).toMatch(/^--no-warnings --import file:\/\/.*\/scripts\/soldeck\/front-check\.mjs$/);
    expect(report!.args).toEqual([command, '--hostname', '127.0.0.1', '--port', '1']);
    // The app is told the address the server really listens on.
    expect(report!.bind).toBe('127.0.0.1');
  }, 60_000);

  test('another loopback name is kept; an address other computers can reach is refused before Next.js starts', () => {
    expect(runWrapper(['start', '--hostname', '::1']).report).toMatchObject({ args: ['start', '--hostname', '::1'], bind: '::1' });
    expect(runWrapper(['start', '-H::1', '-p', '1']).report).toMatchObject({ args: ['start', '--hostname', '::1', '-p', '1'], bind: '::1' });
    expect(runWrapper(['dev', '-H=localhost']).report).toMatchObject({ args: ['dev', '--hostname', 'localhost'], bind: 'localhost' });
    for (const args of [['start', '--hostname', '0.0.0.0'], ['dev', '-H', '::'], ['start', '--hostname=192.168.1.20'], ['start', '-H', '127.0.0.1', '-H', '0.0.0.0'], ['start', '-H0.0.0.0', '.', '--']]) {
      const { status, stderr, report } = runWrapper(args);
      expect(report, args.join(' ')).toBeNull();
      expect(status, args.join(' ')).toBe(2);
      expect(stderr).toMatch(/this computer only|once|"--"/);
    }
    // A setting cannot widen it: the address Next.js is given wins.
    expect(runWrapper(['start'], { SOLDECK_LOCAL_BIND_ADDRESS: '0.0.0.0' }).report).toMatchObject({ bind: '127.0.0.1' });
  }, 60_000);

  test('`build` runs without the front check (it serves nothing) and with Next.js telemetry off unless asked for', () => {
    const { status, stderr, report } = runWrapper(['build'], {});
    expect(status, stderr).toBe(0);
    expect(report).toMatchObject({ marker: false, options: '--no-warnings', args: ['build'], telemetry: '1' });
    expect(runWrapper(['build'], { NEXT_TELEMETRY_DISABLED: '0' }).report).toMatchObject({ telemetry: '0' });
    expect(runWrapper(['serve']).status).toBe(2);
  }, 60_000);

  test('`start` and `dev` refuse to run when VITEST is set in the environment, while `build` still runs', () => {
    for (const command of ['start', 'dev']) {
      const { status, stderr, report } = runWrapper([command], { VITEST: 'true' });
      expect(status, command).toBe(2);
      expect(report, command).toBeNull();
      expect(stderr, command).toContain('VITEST');
    }
    expect(runWrapper(['build'], { VITEST: 'true' }).status).toBe(0);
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

  test('it proves to a command-line tool that it holds the key, for the connection it is asked on, without being sent the key', async () => {
    const challenge = newAccessProofChallenge();
    const secret = readOrCreateAccessKey();
    const answer = await send(server.port, { path: `/api/access?proof=${challenge}` });
    expect(answer.status).toBe(200);
    expect(answer.connection).toMatch(new RegExp(`^127\\.0\\.0\\.1/${server.port}<127\\.0\\.0\\.1/\\d+$`));
    expect(JSON.parse(answer.body)).toEqual({ proof: accessProof(secret, challenge, answer.connection) });
    expect(answer.body).not.toContain(secret);
    expect(hasSecurityHeaders(headersOf(answer))).toBe(true);
    expect(answer.headers['cache-control']).toBe('no-store');
    // The connection is the one the request arrived on, whatever port the caller names.
    const named = await send(server.port, { path: `/api/access?proof=${challenge}`, headers: { Host: '127.0.0.1:9' } });
    expect(JSON.parse(named.body)).toEqual({ proof: accessProof(secret, challenge, named.connection) });
    // The same question on another connection has another answer: an answer passed on is of no use.
    expect(named.connection).not.toBe(answer.connection);
    expect(JSON.parse(named.body).proof).not.toBe(JSON.parse(answer.body).proof);
    // Never handed to the server behind the check.
    expect(answer.body).not.toContain('reached');
    for (const path of ['/api/access?proof=', '/api/access?proof=abc', `/api/access?proof=${challenge}x`, `/api/access?proof=${challenge}&x=1`, `/api/access?proof=${challenge.slice(1)}`]) {
      const refused = await send(server.port, { path });
      expect(refused.status, path).toBe(400);
      expect(refused.body).not.toContain('proof');
    }
    for (const method of ['HEAD', 'PUT', 'DELETE']) {
      expect((await send(server.port, { path: `/api/access?proof=${challenge}`, method })).status, method).toBe(401);
    }
    // A posted form is not a question: no proof.
    const posted = await send(server.port, { path: `/api/access?proof=${challenge}`, method: 'POST', headers: FORM, body: '' });
    expect(posted.status).toBe(400);
    expect(posted.body).not.toContain('proof');
    expect((await send(server.port, { path: `/api/access?proof=${challenge}`, headers: { Host: 'evil.example' } })).status).toBe(403);
    // Another page may not ask either.
    for (const from of [{ 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }, { Origin: 'https://attacker.example' }] as Record<string, string>[]) {
      const asked = await send(server.port, { path: `/api/access?proof=${challenge}`, headers: from });
      expect(asked.status, JSON.stringify(from)).toBe(403);
      expect(asked.body).not.toContain('proof');
    }
  });

  test('the access address needs no key only as a plain GET or POST request', async () => {
    for (const method of ['HEAD', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE', 'PROPFIND']) {
      const answer = await send(server.port, { path: '/api/access?link=abc', method });
      expect(answer.status, method).toBe(401);
      expect(answer.body).not.toContain('reached');
      if (method !== 'HEAD') expect(JSON.parse(answer.body), method).toMatchObject({ code: 'access_link_required' });
    }
    const upgrade = await send(server.port, { path: '/api/access?x', headers: UPGRADE });
    expect(upgrade.status).toBe(401);
    // A server with nobody listening for "asks to continue" turns such a request into a plain one itself, and it is
    // then answered as one, with the same limits. (As an event of its own it needs the key: see the tests below.)
    const asksToContinue = await send(server.port, { path: '/api/access', method: 'POST', headers: { ...FORM, Expect: '100-continue' }, body: 'do=open' });
    expect(asksToContinue.status).toBe(303);
    expect(asksToContinue.headers.location).toBe('/api/access?notice=unavailable');
    // With the key the other kinds of request go on to the server, like any address. A plain GET or POST never does.
    expect((await send(server.port, { path: '/api/access?link=abc', method: 'PUT', headers: key, body: '{}' })).body).toBe('reached PUT /api/access?link=abc');
    expect((await send(server.port, { path: '/api/access?x', headers: { ...UPGRADE, ...key } })).status).toBe(101);
    const posted = await send(server.port, { path: '/api/access?link=abc', method: 'POST', headers: { ...FORM, ...key }, body: 'do=open' });
    expect(posted.status).toBe(303);
    expect(posted.headers.location).toBe('/');
  });

  test('another page cannot use the access address: no link is used, no tab is opened, and a posted form is refused', async () => {
    const own = `http://127.0.0.1:${server.port}`;
    const { ticket } = createAccessLinkTicket();
    for (const from of [
      { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }, { Origin: 'https://attacker.example' }, { Origin: 'null' },
      { Origin: `http://localhost:${server.port}` }, { Origin: own, 'Sec-Fetch-Site': 'cross-site' },
    ] as Record<string, string>[]) {
      for (const body of ['do=open', `do=link&link=${ticket}`]) {
        const posted = await send(server.port, { path: '/api/access', method: 'POST', headers: { ...FORM, ...from }, body });
        expect(posted.status, `${body} ${JSON.stringify(from)}`).toBe(403);
        expect(posted.headers['set-cookie']).toBeUndefined();
        expect(posted.headers.location).toBeUndefined();
      }
      // Not as a request of a page (fetch, an image, a frame's sub-resource) ...
      const fetched = await send(server.port, { path: `/api/access?link=${ticket}`, headers: { ...from, 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'image' } });
      expect(fetched.status, JSON.stringify(from)).toBe(403);
      expect(fetched.headers['set-cookie']).toBeUndefined();
      // ... and a page view gets the page with one link to follow, with the link still unused.
      const viewed = await send(server.port, { path: `/api/access?link=${ticket}&next=%2Fsettings`, headers: { ...from, ...PAGE_VIEW } });
      expect(viewed.status, JSON.stringify(from)).toBe(401);
      expect(viewed.headers['set-cookie']).toBeUndefined();
      expect(viewed.body).toContain('<h1>Continue to Soldeck</h1>');
      expect(viewed.body).toContain(`<a class="button" href="/api/access?link=${ticket}&amp;next=%2Fsettings">Continue</a>`);
      expect(viewed.body).not.toContain('<form');
    }
    // Followed from Soldeck's own page, the link works: it was never used up.
    const followed = await send(server.port, { path: `/api/access?link=${ticket}&next=%2Fsettings`, headers: { ...PAGE_VIEW, 'Sec-Fetch-Site': 'same-origin' } });
    expect(followed.status).toBe(303);
    expect(followed.headers.location).toBe('/settings');
    expect(followed.headers['set-cookie']?.[0]).toContain(`soldeck_access_${server.port}=${readOrCreateAccessKey()};`);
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
    for (const from of [{ 'Sec-Fetch-Site': 'same-origin' }, { Origin: own }, { Origin: own, 'Sec-Fetch-Site': 'same-origin' }] as Record<string, string>[]) {
      expect((await send(server.port, { path: '/_next/mcp', method: 'POST', body: '{}', headers: { ...key, ...from } })).status, JSON.stringify(from)).toBe(200);
      expect((await send(server.port, { path: '/_next/hmr', headers: { ...UPGRADE, ...key, ...from } })).status).toBe(101);
    }
  });

  test('a page view another page started gets a page with one link to follow, with or without the key, and no new link in the terminal', async () => {
    const before = printedLinks(server.output()).length;
    for (const headers of [{ ...key }, {}] as Record<string, string>[]) {
      const answer = await send(server.port, { path: '/settings?x=1', headers: { ...headers, ...PAGE_VIEW, 'Sec-Fetch-Site': 'same-site' } });
      expect(answer.status).toBe(401);
      expect(answer.body).toContain('<h1>Continue to Soldeck</h1>');
      expect(answer.body).toContain('<a class="button" href="/settings?x=1">Continue</a>');
      expect(answer.body).toContain('<p>It leads to <code>/settings?x=1</code>.</p>');
      expect(answer.headers['referrer-policy']).toBe('no-referrer');
      // Nothing follows the link by itself: besides the theme script the page has one that waits for the
      // link to be chosen.
      expect(answer.body.split('<script')).toHaveLength(3);
      expect(answer.body).toContain(".addEventListener('click',function(event){event.preventDefault();location.replace(this.href);});</script>");
      expect(answer.body).not.toContain('http-equiv');
      expect(answer.body).not.toContain('reached');
    }
    await wait(300);
    expect(printedLinks(server.output())).toHaveLength(before);
  });

  test('the link it prints names its own address, whatever Host the caller sent, and nothing else of the caller\'s', async () => {
    // Use up whatever link is outstanding, so that the next refused page view prints one.
    await send(server.port, { path: '/', headers: PAGE_VIEW });
    await wait(300);
    for (const link of printedLinks(server.output())) redeemAccessLinkTicket(new URL(link).searchParams.get('link') ?? '');
    const before = printedLinks(server.output()).length;
    await send(server.port, { path: '/', headers: { ...PAGE_VIEW, Host: '127.0.0.1:9' } });
    for (let tries = 0; tries < 20 && printedLinks(server.output()).length === before; tries++) await wait(100);
    const links = printedLinks(server.output());
    expect(links.length).toBe(before + 1);
    for (const link of links) expect(link).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${server.port}/api/access\\?link=[A-Za-z0-9_-]{43}$`));
    expect(server.output()).not.toContain('127.0.0.1:9/');
    // The printed link is a real one.
    expect(redeemAccessLinkTicket(new URL(links.at(-1)!).searchParams.get('link')!)).toBe(true);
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
      { path: `/api/access?proof=${newAccessProofChallenge()}` }, { path: '/api/access' }, { path: '/api/access?link=abc', headers: PAGE_VIEW },
      { path: '/api/access', method: 'POST', headers: FORM, body: 'do=open' }, { path: '/api/access', method: 'POST', headers: FORM, body: 'do=link&link=abc' },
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
  const CALLER = 50_123;
  // The connections below are stand-ins, which no system lists: the check is told so at once
  // (tests/front-check-peer.test.ts covers the lookup itself).
  beforeAll(() => setPeerLookupForTests(() => ({ status: 'unavailable', reason: 'A stand-in connection.', kind: 'quiet' })));
  afterAll(() => setPeerLookupForTests(null));
  const message = (url: string, options: { method?: string; headers?: Record<string, string>; port?: number; address?: string; callerPort?: number } = {}) => ({
    url, method: options.method ?? 'GET', headers: { host: `127.0.0.1:${PORT}`, ...options.headers },
    socket: {
      localPort: options.port ?? PORT, localAddress: options.address ?? '127.0.0.1', remoteAddress: '127.0.0.1', remotePort: options.callerPort ?? CALLER,
    },
    resume: () => undefined,
  }) as unknown as IncomingMessage;

  test('the proof names the connection the request arrived on, never what the Host says', async () => {
    const challenge = newAccessProofChallenge();
    const secret = readOrCreateAccessKey();
    const answer = checked(message(`/api/access?proof=${challenge}`, { headers: { host: '127.0.0.1:9' } }));
    expect(answer?.status).toBe(200);
    expect(await answer!.json()).toEqual({ proof: accessProof(secret, challenge, `127.0.0.1/${PORT}<127.0.0.1/${CALLER}`) });
    const elsewhere = checked(message(`/api/access?proof=${challenge}`, { port: 5555 }));
    expect(await elsewhere!.json()).toEqual({ proof: accessProof(secret, challenge, `127.0.0.1/5555<127.0.0.1/${CALLER}`) });
    const otherCaller = checked(message(`/api/access?proof=${challenge}`, { callerPort: 50_124 }));
    expect(await otherCaller!.json()).toEqual({ proof: accessProof(secret, challenge, `127.0.0.1/${PORT}<127.0.0.1/50124`) });
    const otherAddress = checked(message(`/api/access?proof=${challenge}`, { address: '::1' }));
    expect(await otherAddress!.json()).toEqual({ proof: accessProof(secret, challenge, `::1/${PORT}<127.0.0.1/${CALLER}`) });
    // An end of the connection that is not known: no proof.
    for (const socket of [{}, { localPort: PORT, localAddress: '127.0.0.1' }, { remotePort: CALLER, remoteAddress: '127.0.0.1' }, { localPort: PORT, localAddress: '127.0.0.1', remoteAddress: '127.0.0.1' }]) {
      const unknown = { ...message(`/api/access?proof=${challenge}`), socket } as unknown as IncomingMessage;
      expect(checked(unknown)?.status, JSON.stringify(socket)).toBe(400);
    }
  });

  test('only a challenge of the right shape is answered, and only a GET request', async () => {
    const challenge = newAccessProofChallenge();
    for (const wrong of ['', 'abc', `${challenge}x`, challenge.slice(1), `${challenge}&x=1`, `${challenge.slice(0, -1)}!`]) {
      const answer = checked(message(`/api/access?proof=${wrong}`));
      expect(answer?.status, wrong).toBe(400);
      expect(await answer!.text()).not.toContain('proof');
    }
    // Any other method needs the key, HEAD included.
    for (const method of ['HEAD', 'PUT', 'DELETE']) {
      expect(checked(message(`/api/access?proof=${challenge}`, { method }))?.status, method).toBe(401);
    }
  });

  test('the access address needs no key only as a plain request: not as an upgrade, not when asked to continue', async () => {
    // Answered here: the page, never "go on to the server".
    for (const answer of [checked(message('/api/access?x=1')), checked(message('/api/access?x=1'), process.env, 'request')]) {
      expect(answer?.status).toBe(401);
      expect(await answer!.text()).toContain('Link this browser to Soldeck');
    }
    expect(checked(message('/api/access?link=x'))?.headers.get('location')).toBe('/api/access?notice=used');
    for (const event of ['upgrade', 'connect', 'checkContinue', 'checkExpectation']) {
      const refused = checked(message('/api/access?link=x'), process.env, event);
      expect(refused?.status, event).toBe(401);
      expect(await refused!.json(), event).toMatchObject({ code: 'access_link_required' });
      expect(checked(message('/api/access?link=x', { headers: { cookie: accessCookie() } }), process.env, event), event).toBeNull();
    }
    for (const method of ['HEAD', 'PUT', 'DELETE', 'OPTIONS', 'TRACE']) {
      expect(checked(message('/api/access?link=x', { method }))?.status, method).toBe(401);
      expect(checked(message('/api/access?link=x', { method, headers: { cookie: accessCookie() } })), method).toBeNull();
    }
  });

  test('a request without a Host is refused, with or without the key', () => {
    for (const cookie of [undefined, accessCookie()]) {
      const bare = { url: '/', method: 'GET', headers: cookie ? { cookie } : {}, socket: { localPort: PORT, localAddress: '127.0.0.1' } } as unknown as IncomingMessage;
      expect(checked(bare)?.status).toBe(400);
      expect(checked({ ...bare, url: '/api/access?link=x' } as unknown as IncomingMessage)?.status).toBe(400);
    }
  });

  test('every checked request tells the app where the server listens, for the link it prints', () => {
    forgetPrintedAccessLink();
    expect(ownOrigin()).toBeNull();
    const response = { statusCode: 0, setHeader: () => undefined, end: () => undefined, destroy: () => undefined };
    // The caller names another port in its Host; the connection says where it really arrived.
    void refuseBeforeTheServer('request', [message('/', { headers: { host: '127.0.0.1:9' }, port: 3120 }), response]);
    expect(ownOrigin()).toBe('http://127.0.0.1:3120');
    void refuseBeforeTheServer('upgrade', [message('/_next/hmr', { port: 3121 }), { on: () => undefined, end: () => undefined, destroy: () => undefined }]);
    expect(ownOrigin()).toBe('http://127.0.0.1:3121');
    forgetPrintedAccessLink();
  });

  test('the check before the server is told which kind of request it is: an upgrade to the access address needs the key', () => {
    const sent: string[] = [];
    const socket = () => ({ on: () => undefined, end: (text?: unknown) => { sent.push(String(text ?? '')); }, destroy: () => undefined });
    const response = { statusCode: 0, setHeader: () => undefined, end: () => undefined, destroy: () => undefined };
    // A plain request for the access address is answered here without the key; the same address as an upgrade needs it.
    expect(refuseBeforeTheServer('request', [message('/api/access?link=x'), response])).toBe(true);
    for (const event of ['upgrade', 'connect']) {
      sent.length = 0;
      expect(refuseBeforeTheServer(event, [message('/api/access?link=x'), socket()]), event).toBe(true);
      expect(sent.join(''), event).toMatch(/^HTTP\/1\.1 401 /);
      expect(refuseBeforeTheServer(event, [message('/api/access?link=x', { headers: { cookie: accessCookie() } }), socket()]), event).toBe(false);
    }
    forgetPrintedAccessLink();
  });
});

describe('only connections to a loopback address of this computer are served', () => {
  test('the addresses that count as this computer', () => {
    // In a process of its own: loading front-check.mjs changes every server of the process it is loaded into.
    const yes = ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1', '::FFFF:127.0.0.1'];
    const no = ['0.0.0.0', '::', '192.168.1.20', '10.0.0.1', '::ffff:192.168.1.20', 'fe80::1', '127.0.0.1.example', '', null];
    const script = `import { isLoopbackAddress } from ${JSON.stringify(pathToFileURL(preload).href)};
      console.log(JSON.stringify(${JSON.stringify([...yes, ...no])}.map(isLoopbackAddress)));`;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual([...yes.map(() => true), ...no.map(() => false)]);
  });

  /** A non-loopback IPv4 address of this computer, or null (a machine with no network). */
  const networkAddress = Object.values(networkInterfaces()).flat().find(entry => entry && !entry.internal && entry.family === 'IPv4')?.address ?? null;

  test('a server started on every address by mistake answers 127.0.0.1 and closes a connection to any other address unanswered', async context => {
    if (!networkAddress) {
      context.skip('Skipped: this computer has no network address to connect to.');
      return;
    }
    const server = await start(preload, { SOLDECK_TEST_LISTEN_HOST: '0.0.0.0' });
    try {
      expect(server.marker).toBe(true);
      // On 127.0.0.1 the checks run as always: with the key the request reaches the server.
      expect((await send(server.port, { path: '/', headers: { Cookie: accessCookie() } })).body).toContain('reached');
      // On the network address the connection is closed before anything reads it, key or not.
      const outside = await new Promise<string>(resolve => {
        const request = http.request({
          host: networkAddress, port: server.port, path: '/', agent: false, headers: { Host: `127.0.0.1:${server.port}`, Cookie: accessCookie() },
        }, response => resolve(`answered ${response.statusCode}`));
        request.on('error', error => resolve(`closed: ${(error as NodeJS.ErrnoException).code}`));
        request.end();
      });
      expect(outside).toMatch(/^closed: (ECONNRESET|EPIPE|ECONNREFUSED)/);
      // It says so where Soldeck runs.
      expect(server.output()).toContain('which other computers can reach');
    } finally {
      server.child.removeAllListeners('exit');
      server.child.kill();
    }
  }, 60_000);
});
