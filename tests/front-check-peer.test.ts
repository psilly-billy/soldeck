/**
 * The check in front of the web server and the user at the other end of a connection
 * (apps/web/src/front-check.ts, apps/web/src/loopback-peer.ts, scripts/soldeck/front-check.mjs).
 *
 * A connection proven to come from a program of another operating-system user is refused, with the
 * access key or without it, as a plain request, an upgrade or a CONNECT. The same user, and a
 * system that cannot say, go on to the access key as before. The system is asked once per
 * connection. The real lookup is covered in tests/loopback-peer.test.ts; here a stand-in says who
 * holds the other end, over real TCP connections.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import http, { type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { forgetReportedPeers, OTHER_USER_MESSAGE, refuseBeforeTheServer, setPeerLookupForTests } from '../apps/web/src/front-check';
import { forgetPrintedAccessLink } from '../apps/web/src/local-access';
import type { PeerSocket, PeerVerdict } from '../apps/web/src/loopback-peer';
import { accessCookie } from './access-cookie';

const rootDir = join(__dirname, '..');

interface Answer { status: number; headers: IncomingHttpHeaders; body: string; clientPort: number }
interface Call { path: string; method?: string; headers?: Record<string, string>; body?: string; agent?: http.Agent | false }

const UPGRADE = { Connection: 'Upgrade', Upgrade: 'websocket' };
const CRLF = String.fromCharCode(13, 10);

/** One request to 127.0.0.1:`port`, as written. */
function send(port: number, call: Call): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port, path: call.path, method: call.method ?? 'GET', agent: call.agent ?? false, setHost: false,
      headers: { Host: `127.0.0.1:${port}`, ...call.headers },
    });
    request.on('response', response => {
      const clientPort = response.socket.localPort ?? 0;
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body, clientPort }));
      response.on('error', reject);
    });
    for (const event of ['upgrade', 'connect'] as const) {
      request.on(event, (response: IncomingMessage, socket: Socket) => {
        const clientPort = socket.localPort ?? 0;
        socket.destroy();
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body: '', clientPort });
      });
    }
    request.on('error', reject);
    request.end(call.body);
  });
}

describe('the check in front of the web server asks who holds the other end of each connection', () => {
  let server: http.Server;
  let port: number;
  /** The connections the stand-in was asked about. */
  const asked: PeerSocket[] = [];
  const said: string[] = [];

  /** The stand-in for the system: answers `verdict` a moment later, as Linux and macOS do. */
  const peerIs = (verdict: PeerVerdict) => {
    asked.length = 0;
    setPeerLookupForTests(socket => {
      asked.push(socket);
      return new Promise(resolve => setTimeout(() => resolve(verdict), 10));
    });
  };

  beforeAll(async () => {
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { said.push(String(parts[0])); });
    // A server with no checks of its own: what reaches it passed the check.
    server = http.createServer((request, response) => {
      void Promise.resolve(refuseBeforeTheServer('request', [request, response])).then(refused => {
        if (!refused) response.end(`reached ${request.method} ${request.url}`);
      });
    });
    for (const [event, reply] of [['upgrade', 'HTTP/1.1 101 Switching Protocols'], ['connect', 'HTTP/1.1 200 Connection Established']] as const) {
      server.on(event, (request: IncomingMessage, socket: Socket, head: Buffer) => {
        void Promise.resolve(refuseBeforeTheServer(event, [request, socket, head])).then(refused => {
          if (!refused) socket.end([reply, 'Connection: Upgrade', 'Upgrade: websocket', '', ''].join(CRLF));
        });
      });
    }
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(() => {
    said.length = 0;
    forgetReportedPeers();
    forgetPrintedAccessLink();
  });
  afterAll(async () => {
    setPeerLookupForTests(null);
    vi.restoreAllMocks();
    await new Promise(resolve => server.close(resolve));
  });

  test('another user is refused with 403 even with the key, as a request, an upgrade and a CONNECT, and is told nothing about who', async () => {
    peerIs({ status: 'other_user', detail: 'user id 1001' });
    const key = { Cookie: accessCookie() };
    const calls: Call[] = [
      { path: '/', headers: key },
      { path: '/api/health', headers: key },
      { path: '/', headers: { ...key, 'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } },
      // The address that needs no key gives another user nothing either: no page, no proof, no tab on the owner's desktop.
      { path: '/api/access' },
      { path: '/api/access?proof=x' },
      { path: '/api/access', method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'do=open' },
    ];
    for (const call of calls) {
      const answer = await send(port, call);
      expect(answer.status, call.path).toBe(403);
      expect(answer.body, call.path).toBe(`${OTHER_USER_MESSAGE}\n`);
      expect(answer.body).not.toMatch(/1001|user id/);
      expect(answer.headers.connection).toBe('close');
    }
    for (const event of ['upgrade', 'connect']) {
      const call: Call = event === 'upgrade' ? { path: '/_next/hmr', headers: { ...key, ...UPGRADE } } : { path: `127.0.0.1:${port}`, method: 'CONNECT', headers: key };
      const answer = await send(port, call);
      expect(answer.status, event).toBe(403);
    }
    expect(asked).toHaveLength(calls.length + 2);
    // The terminal is told, once a minute, and only the terminal hears which user.
    expect(said.filter(line => line.includes('another user of this computer'))).toEqual([expect.stringContaining('user id 1001')]);
  });

  test('the same user, and a system that cannot say, go on to the access key as before', async () => {
    for (const verdict of [{ status: 'same_user' }, { status: 'unavailable', reason: 'Not asked.', kind: 'quiet' }] as PeerVerdict[]) {
      peerIs(verdict);
      expect((await send(port, { path: '/api/health', headers: { Cookie: accessCookie() } })).body, verdict.status).toBe('reached GET /api/health');
      expect((await send(port, { path: '/_next/hmr', headers: { Cookie: accessCookie(), ...UPGRADE, 'Sec-Fetch-Site': 'same-origin' } })).status, verdict.status).toBe(101);
      // The key is still needed.
      expect((await send(port, { path: '/api/health' })).status, verdict.status).toBe(401);
    }
    expect(said).toEqual([]);
  });

  test('a lookup that fails here lets the key decide, and says so in the terminal once', async () => {
    peerIs({ status: 'unavailable', reason: '/proc/net/tcp cannot be read.', kind: 'failed' });
    for (let n = 0; n < 3; n += 1) {
      expect((await send(port, { path: '/api/health', headers: { Cookie: accessCookie() } })).status).toBe(200);
    }
    expect(said).toEqual([expect.stringContaining('/proc/net/tcp cannot be read. It relies on the access key alone.')]);
  });

  test('requests over one kept-open connection ask the system once', async () => {
    peerIs({ status: 'same_user' });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const answers: Answer[] = [];
      for (let n = 0; n < 4; n += 1) answers.push(await send(port, { path: `/api/health?n=${n}`, headers: { Cookie: accessCookie() }, agent }));
      expect(answers.map(answer => answer.body)).toEqual([0, 1, 2, 3].map(n => `reached GET /api/health?n=${n}`));
      // One connection, one lookup.
      expect(new Set(answers.map(answer => answer.clientPort)).size).toBe(1);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ remotePort: answers[0]!.clientPort, localPort: port });
    } finally {
      agent.destroy();
    }
    // A new connection is asked about again.
    await send(port, { path: '/api/health', headers: { Cookie: accessCookie() } });
    expect(asked).toHaveLength(2);
  });

  test('a refused verdict (such as EMFILE or a reset connection) never reaches the server, even with the access key', async () => {
    peerIs({ status: 'refused', reason: 'Soldeck could not check who opened this connection (EMFILE).', statusCode: 503 });
    const answer = await send(port, { path: '/api/health', headers: { Cookie: accessCookie() } });
    expect(answer.status).toBe(503);
    expect(answer.body).not.toContain('EMFILE');
    expect(answer.body).not.toContain('reached');
  });

  test('a connection already known is answered at once, without a promise', async () => {
    peerIs({ status: 'same_user' });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const seen: unknown[] = [];
    const probe = http.createServer((request, response) => {
      const refused = refuseBeforeTheServer('request', [request, response]);
      seen.push(refused);
      void Promise.resolve(refused).then(no => { if (!no) response.end('ok'); });
    });
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    try {
      const probePort = (probe.address() as AddressInfo).port;
      for (let n = 0; n < 2; n += 1) await send(probePort, { path: '/api/health', headers: { Cookie: accessCookie() }, agent });
      expect(seen[0]).toBeInstanceOf(Promise);
      expect(seen[1]).toBe(false);
    } finally {
      agent.destroy();
      await new Promise(resolve => probe.close(resolve));
    }
  });
});

describe('the file loaded before the server waits for a check that answers later', () => {
  // The real front-check.mjs, with a stand-in for the app's check next to it that answers each
  // address in a known way: at once, or a moment later (as when the system is asked who holds the
  // other end of a new connection), refused or not, or not at all.
  const folder = join(rootDir, '.scratch', `front-check-later-${process.pid}-${Date.now()}`);
  let child: ChildProcess;
  let port: number;
  const STAND_IN = [
    'const later = value => new Promise(resolve => setTimeout(() => resolve(value), 30));',
    'const CRLF = String.fromCharCode(13, 10);',
    'function refuse(event, second) {',
    "  if (event === 'upgrade' || event === 'connect') second.end(['HTTP/1.1 403 Forbidden', 'Content-Length: 0', 'Connection: close', '', ''].join(CRLF));",
    "  else { second.statusCode = 403; second.setHeader('Connection', 'close'); second.end('refused later'); }",
    '}',
    'export function refuseBeforeTheServer(event, args) {',
    '  const [message, second] = args;',
    '  switch (message.url) {',
    "    case '/now-refused': refuse(event, second); return true;",
    "    case '/later-refused': return later(true).then(refused => { refuse(event, second); return refused; });",
    "    case '/later-allowed': return later(false);",
    "    case '/later-broken': return later(null).then(() => { throw new Error('broken'); });",
    '    default: return false;',
    '  }',
    '}',
    '',
  ].join('\n');

  beforeAll(async () => {
    mkdirSync(join(folder, 'scripts', 'soldeck'), { recursive: true });
    mkdirSync(join(folder, 'apps', 'web', 'src'), { recursive: true });
    copyFileSync(join(rootDir, 'scripts', 'soldeck', 'front-check.mjs'), join(folder, 'scripts', 'soldeck', 'front-check.mjs'));
    writeFileSync(join(folder, 'apps', 'web', 'src', 'front-check.ts'), STAND_IN);
    const preload = pathToFileURL(join(folder, 'scripts', 'soldeck', 'front-check.mjs')).href;
    child = spawn(process.execPath, ['--import', preload, join(rootDir, 'tests', 'fixtures', 'plain-web-server.mjs')], {
      cwd: rootDir, env: { ...process.env, NODE_OPTIONS: '', SOLDECK_OPEN_BROWSER: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    port = await new Promise<number>((resolve, reject) => {
      let text = '';
      const onData = (chunk: Buffer) => {
        text += chunk.toString();
        const line = text.split('\n').find(one => one.startsWith('{'));
        if (line) resolve((JSON.parse(line) as { port: number }).port);
      };
      child.stdout!.on('data', onData);
      child.stderr!.on('data', onData);
      child.on('exit', code => reject(new Error(`The server stopped (exit ${code}): ${text}`)));
    });
  }, 60_000);
  afterAll(() => {
    child?.removeAllListeners('exit');
    child?.kill();
    rmSync(folder, { recursive: true, force: true });
  });

  test('a request goes on only when the check says so, and a refused one never reaches the server', async () => {
    // The first request also waits for the check to load.
    expect((await send(port, { path: '/later-allowed' })).body).toBe('reached GET /later-allowed');
    expect((await send(port, { path: '/plain' })).body).toBe('reached GET /plain');
    for (const path of ['/later-refused', '/now-refused']) {
      const answer = await send(port, { path });
      expect(answer.status, path).toBe(403);
      expect(answer.body, path).toBe('refused later');
    }
    // A check that fails without answering closes the connection; nothing reaches the server.
    await expect(send(port, { path: '/later-broken' })).rejects.toThrow();
  });

  test('so does an upgrade and a CONNECT', async () => {
    expect((await send(port, { path: '/later-allowed', headers: UPGRADE })).status).toBe(101);
    expect((await send(port, { path: '/later-refused', headers: UPGRADE })).status).toBe(403);
    await expect(send(port, { path: '/later-broken', headers: UPGRADE })).rejects.toThrow();
    // CONNECT names a host and port, not a path, so the stand-in passes it straight on.
    expect((await send(port, { path: `127.0.0.1:${port}`, method: 'CONNECT' })).status).toBe(200);
  });
});
