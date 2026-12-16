/**
 * The local tooling and the access key: `pnpm start` and `pnpm doctor` ask the web app for its
 * health as this user without ever sending the key (the server proves it holds the key, for the
 * connection it is asked on, and the tool then signs its request for that connection);
 * `pnpm access-link` links a browser, prints the cookie for command-line use, or replaces the key.
 */
import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { refuseBeforeTheServer } from '../apps/web/src/front-check';
import * as checks from '../scripts/soldeck/checks';
import { checkAccessKey, checkWebPort, fetchHealth, newAccessLink, probeHttp } from '../scripts/soldeck/checks';
import {
  accessConnectionName, accessProof, accessProofMatches, cookieCarriesKey, forgetCachedAccessKey, newAccessProofChallenge,
  readOrCreateAccessKey, signAccessRequest, redeemAccessLinkTicket,
} from '../packages/core/src/local-access-key';

/** The folder the web app (this test process, through the front check) keeps its key in. */
const appEnv = { SOLDECK_ACCESS_DIR: process.env.SOLDECK_ACCESS_DIR };
const HEALTH = { status: 'ready', worker: { status: 'fresh' } };

interface Seen { url: string; cookie: string | undefined; signature: string | undefined; socket: Socket }
interface Listener { server: Server; port: number; seen: Seen[] }

/** A program listening on a loopback port. `answer` is called for every request it receives. */
async function listen(
  answer: (request: IncomingMessage, response: ServerResponse, self: Listener) => void, host = '127.0.0.1', port = 0,
): Promise<Listener> {
  const self: Listener = { server: null as unknown as Server, port: 0, seen: [] };
  self.server = createServer((request, response) => {
    self.seen.push({
      url: request.url ?? '', cookie: request.headers.cookie, signature: request.headers['x-soldeck-signature'] as string | undefined,
      socket: request.socket,
    });
    answer(request, response, self);
  });
  await new Promise<void>((resolve, reject) => {
    self.server.once('error', reject);
    self.server.listen(port, host, resolve);
  });
  self.port = (self.server.address() as AddressInfo).port;
  return self;
}

const json = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
};

/** This user's Soldeck: the real check in front, and health behind it. */
const soldeckHandler = (request: IncomingMessage, response: ServerResponse) => {
  // A promise while the system is asked who holds the other end of a new connection (loopback-peer.ts).
  void Promise.resolve(refuseBeforeTheServer('request', [request, response])).then(refused => {
    if (!refused) json(response, 200, HEALTH);
  });
};
const soldeck = (host = '127.0.0.1', port = 0) => listen(soldeckHandler, host, port);

/** One GET over a connection of the caller's own. */
function plainGet(host: string, port: number, target: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({ host, port, path: target, method: 'GET', headers, agent: false }, answer => {
      const chunks: Buffer[] = [];
      answer.on('data', chunk => chunks.push(chunk));
      answer.on('end', () => resolve({ status: answer.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    outgoing.once('error', reject);
    outgoing.end();
  });
}

/** The connection a request arrived on, as the server that received it names it. */
const connectionAt = (request: IncomingMessage) => accessConnectionName({
  serverAddress: request.socket.localAddress, serverPort: request.socket.localPort,
  clientAddress: request.socket.remoteAddress, clientPort: request.socket.remotePort,
})!;

const listeners: Listener[] = [];
const started = async (listener: Promise<Listener>) => {
  listeners.push(await listener);
  return listeners.at(-1)!;
};

/** What a listener must never have been sent: the key, in any header, or a request signed with it. */
function expectNothingOfTheKey(seen: Seen[], key: string) {
  for (const one of seen) {
    expect(one.cookie, one.url).toBeUndefined();
    expect(one.signature, one.url).toBeUndefined();
    expect(one.url).not.toContain(key);
  }
}

let folder: string;
let serverKey = '';

beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), 'soldeck-access-tooling-'));
  forgetCachedAccessKey();
  serverKey = readOrCreateAccessKey(folder);
});

afterEach(async () => {
  for (const listener of listeners.splice(0)) {
    listener.server.closeAllConnections();
    await new Promise(resolve => listener.server.close(resolve));
  }
  rmSync(folder, { recursive: true, force: true });
  forgetCachedAccessKey();
});

describe('asking the running web app for its health', () => {
  test('this user\'s Soldeck proves it holds the key first, and is then asked with a signature on that same connection: the key is never sent', async () => {
    const app = await started(soldeck());
    expect(await fetchHealth(app.port, 3_000, appEnv)).toEqual(HEALTH);
    const key = readOrCreateAccessKey();
    expect(app.seen.map(one => [one.url.replace(/=.*/, '=<challenge>'), one.cookie])).toEqual([
      ['/api/access?proof=<challenge>', undefined],
      ['/api/health', undefined],
    ]);
    expect(app.seen[0].signature).toBeUndefined();
    expect(app.seen[1].signature).toMatch(/^v1 \d+ 127\.0\.0\.1\/\d+<127\.0\.0\.1\/\d+ [0-9a-f]{64}$/);
    expect(app.seen[1].signature).not.toContain(key);
    expect(app.seen[1].signature!.split(' ')[2]).toBe(`127.0.0.1/${app.port}<127.0.0.1/${app.seen[1].socket.remotePort}`);
    expect(app.seen[1].socket).toBe(app.seen[0].socket);
  });

  test('the proof is made with the key, for one connection, and does not contain the key', () => {
    const challenge = newAccessProofChallenge();
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newAccessProofChallenge()).not.toBe(challenge);
    const connection = accessConnectionName({ serverAddress: '127.0.0.1', serverPort: 3000, clientAddress: '127.0.0.1', clientPort: 50_001 })!;
    expect(connection).toBe('127.0.0.1/3000<127.0.0.1/50001');
    const proof = accessProof(serverKey, challenge, connection);
    expect(proof).toMatch(/^[0-9a-f]{64}$/);
    expect(proof).not.toContain(serverKey);
    expect(accessProofMatches(proof, serverKey, challenge, connection)).toBe(true);
    // Another server port, another caller port, another address at either end: another connection.
    for (const other of [
      { serverAddress: '127.0.0.1', serverPort: 3001, clientAddress: '127.0.0.1', clientPort: 50_001 },
      { serverAddress: '127.0.0.1', serverPort: 3000, clientAddress: '127.0.0.1', clientPort: 50_002 },
      { serverAddress: '::1', serverPort: 3000, clientAddress: '127.0.0.1', clientPort: 50_001 },
      { serverAddress: '127.0.0.1', serverPort: 3000, clientAddress: '::1', clientPort: 50_001 },
      { serverAddress: '127.0.0.2', serverPort: 3000, clientAddress: '127.0.0.1', clientPort: 50_001 },
    ]) {
      expect(accessProofMatches(proof, serverKey, challenge, accessConnectionName(other)!), JSON.stringify(other)).toBe(false);
    }
    expect(accessProofMatches(proof, serverKey, newAccessProofChallenge(), connection)).toBe(false);
    expect(accessProofMatches(proof, `${serverKey.slice(0, -1)}${serverKey.endsWith('A') ? 'B' : 'A'}`, challenge, connection)).toBe(false);
    for (const wrong of [undefined, null, 1, '', proof.toUpperCase(), `${proof}0`, proof.slice(1), [proof]]) {
      expect(accessProofMatches(wrong, serverKey, challenge, connection), String(wrong)).toBe(false);
    }
    // A proof and a request signature are different values for the same words: one cannot stand in for the other.
    expect(signAccessRequest(serverKey, { method: 'GET', target: challenge, connection }, 0)).not.toContain(proof);
  });

  test('a connection is named the same at both ends, and only when both ends are known', () => {
    // An IPv4 connection accepted by an IPv6 socket.
    expect(accessConnectionName({ serverAddress: '::ffff:127.0.0.1', serverPort: 3000, clientAddress: '::FFFF:127.0.0.1', clientPort: 5 }))
      .toBe('127.0.0.1/3000<127.0.0.1/5');
    expect(accessConnectionName({ serverAddress: '::1', serverPort: 3000, clientAddress: '::1', clientPort: 5 })).toBe('::1/3000<::1/5');
    for (const broken of [
      { serverAddress: undefined, serverPort: 3000, clientAddress: '127.0.0.1', clientPort: 5 },
      { serverAddress: '127.0.0.1', serverPort: undefined, clientAddress: '127.0.0.1', clientPort: 5 },
      { serverAddress: '127.0.0.1', serverPort: 3000, clientAddress: undefined, clientPort: 5 },
      { serverAddress: '127.0.0.1', serverPort: 3000, clientAddress: '127.0.0.1', clientPort: undefined },
      { serverAddress: '127.0.0.1', serverPort: 0, clientAddress: '127.0.0.1', clientPort: 5 },
      { serverAddress: '127.0.0.1', serverPort: 3000, clientAddress: '127.0.0.1', clientPort: 70_000 },
      { serverAddress: 'a b', serverPort: 3000, clientAddress: '127.0.0.1', clientPort: 5 },
      { serverAddress: '127.0.0.1/3000<x', serverPort: 3000, clientAddress: '127.0.0.1', clientPort: 5 },
    ]) {
      expect(accessConnectionName(broken), JSON.stringify(broken)).toBeNull();
    }
  });

  test.each([
    ['answers every request with a page', (_request: IncomingMessage, response: ServerResponse) => {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end('<h1>hello</h1>');
    }],
    ['answers every request like a healthy Soldeck', (_request: IncomingMessage, response: ServerResponse) => json(response, 200, { ...HEALTH, proof: 'f'.repeat(64) })],
    ['answers the question with a proof of its own making', (request: IncomingMessage, response: ServerResponse) => {
      const challenge = new URL(request.url ?? '', 'http://x').searchParams.get('proof') ?? '';
      json(response, 200, request.url?.startsWith('/api/access') ? { proof: accessProof('A'.repeat(43), challenge, connectionAt(request)) } : HEALTH);
    }],
    ['says 401 like a Soldeck that is not linked', (_request: IncomingMessage, response: ServerResponse) => json(response, 401, { error: 'not linked', code: 'access_link_required' })],
    ['redirects to another place', (_request: IncomingMessage, response: ServerResponse) => {
      response.writeHead(307, { Location: 'http://127.0.0.1:1/api/health' });
      response.end();
    }],
  ] as [string, (request: IncomingMessage, response: ServerResponse, self: Listener) => void][])(
    'a program on the port that %s is sent nothing of the key', async (_name, answer) => {
      const other = await started(listen(answer));
      expect(await fetchHealth(other.port, 3_000, appEnv)).toBeNull();
      const result = await checkWebPort({ ...appEnv, SOLDECK_WEB_PORT: String(other.port) });
      expect(result.running).toBeNull();
      expect(result.result.status).toBe('fail');
      await probeHttp(other.port);
      expect(other.seen.length).toBeGreaterThanOrEqual(3);
      expectNothingOfTheKey(other.seen, readOrCreateAccessKey());
    },
  );

  test('a program that passes the question on to the real Soldeck on another port gets nothing', async () => {
    const app = await started(soldeck());
    const relay = await started(listen((request, response) => {
      void plainGet('127.0.0.1', app.port, request.url ?? '/').then(answer => json(response, answer.status, JSON.parse(answer.body)));
    }));
    expect(await fetchHealth(relay.port, 3_000, appEnv)).toBeNull();
    // The real Soldeck did answer the question, for the relay's own connection to it.
    expect(app.seen.map(one => one.url.replace(/=.*/, '='))).toEqual(['/api/access?proof=']);
    expect(relay.seen).toHaveLength(1);
    expectNothingOfTheKey([...relay.seen, ...app.seen], readOrCreateAccessKey());
  });

  test('a program on 127.0.0.1 that passes the question on to a Soldeck on the same port of [::1] gets nothing', async () => {
    let app: Listener | null = null;
    let relay: Listener | null = null;
    // The same port number on both loopback addresses.
    for (let attempt = 0; attempt < 20 && !relay; attempt++) {
      let candidate: Listener;
      try {
        candidate = await soldeck('::1');
      } catch {
        // No IPv6 loopback on this computer: the case cannot arise here.
        return;
      }
      listeners.push(candidate);
      const inFront = candidate;
      try {
        relay = await started(listen((request, response) => {
          void plainGet('::1', inFront.port, request.url ?? '/', request.headers.cookie ? { Cookie: request.headers.cookie } : {})
            .then(answer => json(response, answer.status, JSON.parse(answer.body)));
        }, '127.0.0.1', candidate.port));
        app = candidate;
      } catch {
        relay = null;
      }
    }
    expect(relay, 'no port free on both loopback addresses').not.toBeNull();
    expect(relay!.port).toBe(app!.port);

    expect(await fetchHealth(relay!.port, 3_000, appEnv)).toBeNull();
    // The relay was asked the question and nothing after it.
    expect(relay!.seen.map(one => one.url.replace(/=.*/, '='))).toEqual(['/api/access?proof=']);
    expectNothingOfTheKey([...relay!.seen, ...app!.seen], readOrCreateAccessKey());
    // The port number is the same, so only the connection tells the two apart.
    expect(await fetchHealth(app!.port, 3_000, appEnv)).toBeNull();
  });

  test('a program that takes the question, lets go of the port and waits for Soldeck to start there gets nothing', async () => {
    let port = 0;
    let soldeckStarted = false;
    const waiting = await started(listen((request, response, self) => {
      if (!request.url?.startsWith('/api/access?proof=')) {
        json(response, 200, HEALTH);
        return;
      }
      // Stop listening; the accepted connection stays open. Then the owner's Soldeck starts on the port.
      self.server.close();
      setTimeout(() => {
        void started(soldeck('127.0.0.1', port)).then(() => {
          soldeckStarted = true;
          return plainGet('127.0.0.1', port, request.url ?? '/');
        }).then(answer => json(response, answer.status, JSON.parse(answer.body)));
      }, 200);
    }));
    port = waiting.port;

    expect(await fetchHealth(port, 3_000, appEnv)).toBeNull();
    expect(soldeckStarted).toBe(true);
    expect(waiting.seen.map(one => one.url.replace(/=.*/, '='))).toEqual(['/api/access?proof=']);
    expectNothingOfTheKey(waiting.seen, readOrCreateAccessKey());
  });

  test('nothing is sent on another connection than the one the proof arrived on', async () => {
    const key = readOrCreateAccessKey();
    // Proves itself correctly, then closes the connection: the next request would need a new one.
    const closing = await started(listen((request, response) => {
      const challenge = new URL(request.url ?? '', 'http://x').searchParams.get('proof') ?? '';
      if (request.url?.startsWith('/api/access')) json(response, 200, { proof: accessProof(key, challenge, connectionAt(request)) }, { Connection: 'close' });
      else json(response, 200, HEALTH);
    }));
    expect(await fetchHealth(closing.port, 3_000, appEnv)).toBeNull();
    expect(closing.seen.length).toBeGreaterThanOrEqual(1);
    for (const one of closing.seen) expect(one.url).toMatch(/^\/api\/access\?proof=/);
    expectNothingOfTheKey(closing.seen, key);
  });

  test('what the tool does send is of no use to whoever sees it: a signed request is refused on any other connection', async () => {
    const app = await started(soldeck());
    const second = await started(soldeck());
    expect(await fetchHealth(app.port, 3_000, appEnv)).toEqual(HEALTH);
    const signature = app.seen[1].signature!;
    const replay = (port: number, target: string) => plainGet('127.0.0.1', port, target, { 'X-Soldeck-Signature': signature });
    // The same request, sent again by somebody else: over a connection of their own.
    const again = await replay(app.port, '/api/health');
    expect(again.status).toBe(401);
    expect(JSON.parse(again.body)).toMatchObject({ code: 'access_link_required' });
    // To another Soldeck of this user, and for another address.
    expect((await replay(second.port, '/api/health')).status).toBe(401);
    expect((await replay(app.port, '/api/projects')).status).toBe(401);
    // A signature for the very connection it is sent on passes: that is what the tool does.
    const own = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const outgoing = httpRequest({ host: '127.0.0.1', port: app.port, path: '/api/health', method: 'GET', agent: false });
      outgoing.once('error', reject);
      outgoing.once('response', answer => {
        const chunks: Buffer[] = [];
        answer.on('data', chunk => chunks.push(chunk));
        answer.on('end', () => resolve({ status: answer.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      });
      outgoing.once('socket', socket => socket.once('connect', () => {
        const connection = accessConnectionName({
          serverAddress: socket.remoteAddress, serverPort: socket.remotePort, clientAddress: socket.localAddress, clientPort: socket.localPort,
        })!;
        outgoing.setHeader('X-Soldeck-Signature', signAccessRequest(readOrCreateAccessKey(), { method: 'GET', target: '/api/health', connection }));
        outgoing.end();
      }));
    });
    expect(own.status).toBe(200);
    expect(JSON.parse(own.body)).toEqual(HEALTH);
  });

  test('a Soldeck that another user runs (another key) does not count as "already running here", and is sent nothing of this key', async () => {
    const app = await started(soldeck());
    const other = { SOLDECK_ACCESS_DIR: folder };
    expect(await fetchHealth(app.port, 3_000, other)).toBeNull();
    expect(await probeHttp(app.port)).toBe(401);
    const result = await checkWebPort({ ...other, SOLDECK_WEB_PORT: String(app.port) });
    expect(result.running).toBeNull();
    expect(result.result.fix?.join(' ')).toContain('another access key');
    expectNothingOfTheKey(app.seen, serverKey);
  });

  test('a Soldeck left running from before an update is not recognised, and the check says to restart it', async () => {
    // What a Soldeck of the version before answered: a proof that names the port only, and 401 for anything without the key.
    const before = await started(listen((request, response) => {
      const challenge = new URL(request.url ?? '', 'http://x').searchParams.get('proof');
      if (challenge) json(response, 200, { proof: createHmac('sha256', readOrCreateAccessKey()).update(`soldeck-access-proof:v1:${before.port}:${challenge}`).digest('hex') });
      else json(response, 401, { error: 'not linked', code: 'access_link_required' });
    }));
    expect(await fetchHealth(before.port, 3_000, appEnv)).toBeNull();
    const { result, running } = await checkWebPort({ ...appEnv, SOLDECK_WEB_PORT: String(before.port) });
    expect(running).toBeNull();
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('HTTP 401');
    // The most likely cause first, with what to do about it; the other cause still named.
    const fix = result.fix ?? [];
    const update = fix.findIndex(line => line.includes('started before an update: stop it and start it again'));
    const otherKey = fix.findIndex(line => line.includes('another access key'));
    expect(update).toBeGreaterThan(-1);
    expect(otherKey).toBeGreaterThan(update);
    expectNothingOfTheKey(before.seen, readOrCreateAccessKey());
    // A program that answers something else than 401 is told nothing about updates.
    const page = await started(listen((_request, response) => json(response, 404, {})));
    const other = await checkWebPort({ ...appEnv, SOLDECK_WEB_PORT: String(page.port) });
    expect(other.result.fix?.join(' ')).not.toContain('update');
  });

  test('no function of the tooling sends the key anywhere', () => {
    expect(Object.keys(checks).filter(name => /cookie/i.test(name))).toEqual([]);
    const source = readFileSync('scripts/soldeck/checks.ts', 'utf8');
    // The tools sign; they have no way to make the header that carries the key.
    expect(source).not.toMatch(/accessCookieHeader|accessSetCookie|[Cc]ookie/);
    expect(source).toContain('sign: connection => signAccessRequest(key, { method: \'GET\', target: healthPath, connection })');
    // The key goes into two functions and nowhere else: the comparison of the proof, and the signature.
    const uses = source.split('\n').map(line => line.trim()).filter(line => /\bkey\b/.test(line) && !/^(\/\/|\*|\/\*)/.test(line) && !/'[^']*\bkey\b[^']*'|`[^`]*\bkey\b[^`]*`/.test(line));
    expect(uses).toEqual([
      'let key: string;',
      'key = readOrCreateAccessKey(accessDirectory(env));',
      'if (!accessProofMatches(answer, key, challenge, proof.connection)) return null;',
      "sign: connection => signAccessRequest(key, { method: 'GET', target: healthPath, connection }),",
    ]);
    // A signed request leaves on the connection the proof came on, or not at all.
    expect(source).toContain('const connection = socket === signedOn.socket ? connectionNameOf(socket) : null;');
    // Asked by number: under the name `localhost` another program may answer (on [::1]).
    expect(source).toContain("httpRequest({ host: '127.0.0.1', port, path, method: 'GET', agent, headers: { Accept: 'application/json' } })");
    expect(source).not.toMatch(/localhost:|host: 'localhost'/);
    for (const file of ['scripts/soldeck/start.ts', 'scripts/soldeck/doctor.ts', 'scripts/soldeck/setup.ts', 'scripts/soldeck/start-open.ts']) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/accessCookieHeader|readOrCreateAccessKey|[Cc]ookie:/);
    }
  });

  test('an answer of any length is given up on in time', async () => {
    for (const kind of ['huge', 'endless'] as const) {
      const other = await started(listen((_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        if (kind === 'huge') {
          response.end(Buffer.alloc(3 * 1024 * 1024, 0x20));
        } else {
          const timer = setInterval(() => response.write(' '), 20);
          response.on('close', () => clearInterval(timer));
        }
      }));
      const before = Date.now();
      expect(await fetchHealth(other.port, 600, appEnv), kind).toBeNull();
      expect(Date.now() - before, kind).toBeLessThan(3_000);
      expectNothingOfTheKey(other.seen, readOrCreateAccessKey());
    }
  });

  test('nothing listening: no health, no status', async () => {
    const gone = await listen(() => undefined);
    await new Promise(resolve => gone.server.close(resolve));
    expect(await fetchHealth(gone.port, 1_000, appEnv)).toBeNull();
    expect(await probeHttp(gone.port, 1_000)).toBeNull();
  });

  test('the key check passes where the key can be kept and fails, with what to do, where it cannot', async () => {
    expect(checkAccessKey({ SOLDECK_ACCESS_DIR: folder })).toMatchObject({ title: 'Access key', status: 'pass' });
    const nowhere = { SOLDECK_ACCESS_DIR: path.join(import.meta.filename, 'no-such-folder') };
    const impossible = checkAccessKey(nowhere);
    expect(impossible).toMatchObject({ title: 'Access key', status: 'fail', need: 'now' });
    expect(impossible.fix?.join(' ')).toContain('SOLDECK_ACCESS_DIR');
    // Without a key the tool asks nothing that needs one.
    const app = await started(soldeck());
    expect(await fetchHealth(app.port, 3_000, nowhere)).toBeNull();
    expect(app.seen).toEqual([]);
  });

  test('the link `pnpm start` prints is for its port and works once; it can say where the browser goes next', () => {
    const link = newAccessLink(3456, { SOLDECK_ACCESS_DIR: folder });
    const ticket = /^http:\/\/127\.0\.0\.1:3456\/api\/access\?link=([A-Za-z0-9_-]{43})$/.exec(link)?.[1];
    expect(ticket, link).toBeTruthy();
    expect(redeemAccessLinkTicket(ticket!, folder)).toBe(true);
    expect(redeemAccessLinkTicket(ticket!, folder)).toBe(false);
    expect(newAccessLink(3456, { SOLDECK_ACCESS_DIR: folder }, '/projects/p1?tab=map'))
      .toMatch(/^http:\/\/127\.0\.0\.1:3456\/api\/access\?link=[A-Za-z0-9_-]{43}&next=%2Fprojects%2Fp1%3Ftab%3Dmap$/);
    expect(newAccessLink(3456, { SOLDECK_ACCESS_DIR: folder }, 'https://evil.example/')).toMatch(/\?link=[A-Za-z0-9_-]{43}$/);
  });
});

describe('pnpm access-link', () => {
  const run = promisify(execFile);
  const command = (...args: string[]) => run(process.execPath, ['--import', 'tsx', 'scripts/soldeck/access-link.ts', ...args], {
    env: { ...process.env, SOLDECK_ACCESS_DIR: folder, SOLDECK_WEB_PORT: '3456' }, windowsHide: true,
  }).then(result => ({ code: 0, stdout: result.stdout, stderr: result.stderr }),
    (error: { code?: number; stdout?: string; stderr?: string }) => ({ code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }));

  test('is a script of the root package.json, under a name pnpm has no command for', () => {
    const scripts = (JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }).scripts;
    expect(scripts['access-link']).toBe('node --import tsx scripts/soldeck/access-link.ts');
  });

  test('prints a fresh link for the configured port; the link works once and the key is not printed', async () => {
    const { code, stdout } = await command();
    expect(code).toBe(0);
    const ticket = /Open this link once to use Soldeck in this browser: http:\/\/127\.0\.0\.1:3456\/api\/access\?link=([A-Za-z0-9_-]{43})\n/.exec(stdout)?.[1];
    expect(ticket, stdout).toBeTruthy();
    expect(stdout).not.toContain(serverKey);
    expect(redeemAccessLinkTicket(ticket!, folder)).toBe(true);
    expect((await command('--port', '4567')).stdout).toContain('http://127.0.0.1:4567/api/access?link=');
  }, 60_000);

  test('--cookie prints the Cookie header value and nothing else', async () => {
    const { code, stdout } = await command('--cookie');
    expect(code).toBe(0);
    expect(stdout).toBe(`soldeck_access=${serverKey}\n`);
  }, 60_000);

  test('--reset replaces the key, so every browser must be linked again, and prints a new link', async () => {
    const { code, stdout } = await command('--reset');
    expect(code).toBe(0);
    expect(stdout).toContain('Every browser must be linked again');
    expect(stdout).toContain('http://127.0.0.1:3456/api/access?link=');
    forgetCachedAccessKey();
    const after = readOrCreateAccessKey(folder);
    expect(after).not.toBe(serverKey);
    expect(cookieCarriesKey(`soldeck_access=${serverKey}`, after)).toBe(false);
    expect(cookieCarriesKey(`soldeck_access=${after}`, after)).toBe(true);
    expect(stdout).not.toContain(after);
  }, 60_000);

  test('an option it does not know is refused with the usage', async () => {
    const { code, stderr } = await command('--print-key');
    expect(code).toBe(2);
    expect(stderr).toContain('Usage: pnpm access-link');
    expect((await command('--cookie', '--reset')).code).toBe(2);
  }, 60_000);
});
