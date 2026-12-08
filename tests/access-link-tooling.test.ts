/**
 * The local tooling and the access key: `pnpm start` and `pnpm doctor` ask the web app for its
 * health as this user, and send the key only to a program that has proved it holds the same key;
 * `pnpm access-link` links a browser, prints the cookie for command-line use, or replaces the key.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { refuseBeforeTheServer } from '../apps/web/src/front-check';
import * as checks from '../scripts/soldeck/checks';
import { checkAccessKey, checkWebPort, fetchHealth, newAccessLink, probeHttp } from '../scripts/soldeck/checks';
import {
  accessCookieHeader, accessProof, accessProofMatches, cookieCarriesKey, forgetCachedAccessKey, newAccessProofChallenge,
  readOrCreateAccessKey, useAccessLinkTicket,
} from '../packages/core/src/local-access-key';

/** The folder the web app (this test process, through the front check) keeps its key in. */
const appEnv = { SOLDECK_ACCESS_DIR: process.env.SOLDECK_ACCESS_DIR };
const HEALTH = { status: 'ready', worker: { status: 'fresh' } };

interface Seen { url: string; cookie: string | undefined; socket: Socket }
interface Listener { server: Server; port: number; seen: Seen[] }

/** A program listening on a loopback port. `answer` is called for every request it receives. */
async function listen(answer: (request: IncomingMessage, response: ServerResponse, self: Listener) => void): Promise<Listener> {
  const self: Listener = { server: null as unknown as Server, port: 0, seen: [] };
  self.server = createServer((request, response) => {
    self.seen.push({ url: request.url ?? '', cookie: request.headers.cookie, socket: request.socket });
    answer(request, response, self);
  });
  await new Promise<void>(resolve => self.server.listen(0, '127.0.0.1', resolve));
  self.port = (self.server.address() as AddressInfo).port;
  return self;
}

const json = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
};

/** This user's Soldeck: the real check in front, and health behind it. */
const soldeck = () => listen((request, response) => {
  if (refuseBeforeTheServer('request', [request, response])) return;
  json(response, 200, HEALTH);
});

const listeners: Listener[] = [];
const started = async (listener: Promise<Listener>) => {
  listeners.push(await listener);
  return listeners.at(-1)!;
};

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
  test('this user\'s Soldeck proves it holds the key first, and gets the key on that same connection', async () => {
    const app = await started(soldeck());
    expect(await fetchHealth(app.port, 3_000, appEnv)).toEqual(HEALTH);
    const key = readOrCreateAccessKey();
    expect(app.seen.map(one => [one.url.replace(/=.*/, '=<challenge>'), one.cookie])).toEqual([
      ['/api/access?proof=<challenge>', undefined],
      ['/api/health', accessCookieHeader(key)],
    ]);
    expect(app.seen[1].socket).toBe(app.seen[0].socket);
  });

  test('the proof is made with the key, for the port the server listens on, and does not contain the key', () => {
    const challenge = newAccessProofChallenge();
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newAccessProofChallenge()).not.toBe(challenge);
    const proof = accessProof(serverKey, challenge, 3000);
    expect(proof).toMatch(/^[0-9a-f]{64}$/);
    expect(proof).not.toContain(serverKey);
    expect(accessProofMatches(proof, serverKey, challenge, 3000)).toBe(true);
    expect(accessProofMatches(proof, serverKey, challenge, 3001)).toBe(false);
    expect(accessProofMatches(proof, serverKey, newAccessProofChallenge(), 3000)).toBe(false);
    expect(accessProofMatches(proof, `${serverKey.slice(0, -1)}${serverKey.endsWith('A') ? 'B' : 'A'}`, challenge, 3000)).toBe(false);
    for (const wrong of [undefined, null, 1, '', proof.toUpperCase(), `${proof}0`, proof.slice(1), [proof]]) {
      expect(accessProofMatches(wrong, serverKey, challenge, 3000), String(wrong)).toBe(false);
    }
  });

  test.each([
    ['answers every request with a page', (_request: IncomingMessage, response: ServerResponse) => {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end('<h1>hello</h1>');
    }],
    ['answers every request like a healthy Soldeck', (_request: IncomingMessage, response: ServerResponse) => json(response, 200, { ...HEALTH, proof: 'f'.repeat(64) })],
    ['answers the question with a proof of its own making', (request: IncomingMessage, response: ServerResponse, self: Listener) => {
      const challenge = new URL(request.url ?? '', 'http://x').searchParams.get('proof') ?? '';
      json(response, 200, request.url?.startsWith('/api/access') ? { proof: accessProof('A'.repeat(43), challenge, self.port) } : HEALTH);
    }],
    ['says 401 like a Soldeck that is not linked', (_request: IncomingMessage, response: ServerResponse) => json(response, 401, { error: 'not linked', code: 'access_link_required' })],
    ['redirects to another place', (_request: IncomingMessage, response: ServerResponse) => {
      response.writeHead(307, { Location: 'http://127.0.0.1:1/api/health' });
      response.end();
    }],
  ] as [string, (request: IncomingMessage, response: ServerResponse, self: Listener) => void][])(
    'a program on the port that %s is never sent the key', async (_name, answer) => {
      const other = await started(listen(answer));
      expect(await fetchHealth(other.port, 3_000, appEnv)).toBeNull();
      const result = await checkWebPort({ ...appEnv, SOLDECK_WEB_PORT: String(other.port) });
      expect(result.running).toBeNull();
      expect(result.result.status).toBe('fail');
      await probeHttp(other.port);
      expect(other.seen.length).toBeGreaterThanOrEqual(3);
      for (const one of other.seen) expect(one.cookie, one.url).toBeUndefined();
    },
  );

  test('a program that passes the question on to the real Soldeck on another port is not sent the key either', async () => {
    const app = await started(soldeck());
    const relay = await started(listen((request, response) => {
      void fetch(`http://127.0.0.1:${app.port}${request.url}`).then(async answer => {
        response.writeHead(answer.status, { 'Content-Type': 'application/json' });
        response.end(await answer.text());
      });
    }));
    expect(await fetchHealth(relay.port, 3_000, appEnv)).toBeNull();
    // The real Soldeck did answer the question, for its own port.
    expect(app.seen.map(one => one.url.replace(/=.*/, '='))).toEqual(['/api/access?proof=']);
    expect(relay.seen).toHaveLength(1);
    for (const one of [...relay.seen, ...app.seen]) expect(one.cookie).toBeUndefined();
  });

  test('the key is not sent on another connection than the one the proof arrived on', async () => {
    const key = readOrCreateAccessKey();
    // Proves itself correctly, then closes the connection: the next request would need a new one.
    const closing = await started(listen((request, response, self) => {
      const challenge = new URL(request.url ?? '', 'http://x').searchParams.get('proof') ?? '';
      if (request.url?.startsWith('/api/access')) json(response, 200, { proof: accessProof(key, challenge, self.port) }, { Connection: 'close' });
      else json(response, 200, HEALTH);
    }));
    expect(await fetchHealth(closing.port, 3_000, appEnv)).toBeNull();
    expect(closing.seen.length).toBeGreaterThanOrEqual(1);
    for (const one of closing.seen) {
      expect(one.url).toMatch(/^\/api\/access\?proof=/);
      expect(one.cookie).toBeUndefined();
    }
  });

  test('a Soldeck that another user runs (another key) does not count as "already running here", and is not sent this key', async () => {
    const app = await started(soldeck());
    const other = { SOLDECK_ACCESS_DIR: folder };
    expect(await fetchHealth(app.port, 3_000, other)).toBeNull();
    expect(await probeHttp(app.port)).toBe(401);
    const result = await checkWebPort({ ...other, SOLDECK_WEB_PORT: String(app.port) });
    expect(result.running).toBeNull();
    expect(result.result.fix?.join(' ')).toContain('another access key');
    for (const one of app.seen) expect(one.cookie, one.url).toBeUndefined();
  });

  test('no function of the tooling hands out the key as a request header', () => {
    expect(Object.keys(checks).filter(name => /cookie/i.test(name))).toEqual([]);
    const source = readFileSync('scripts/soldeck/checks.ts', 'utf8');
    // The one place the key leaves the tooling: after the proof, on the proof's connection.
    expect(source.match(/accessCookieHeader\(/g)).toHaveLength(1);
    expect(source).toContain("{ cookie: accessCookieHeader(key), onlyOn: proof.socket }");
    // Asked by number: under the name `localhost` another program may answer (on [::1]).
    expect(source).toContain("host: '127.0.0.1', port, path, method: 'GET', agent,");
    expect(source).not.toMatch(/localhost:|host: 'localhost'/);
    for (const file of ['scripts/soldeck/start.ts', 'scripts/soldeck/doctor.ts', 'scripts/soldeck/setup.ts']) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/accessCookieHeader|readOrCreateAccessKey|[Cc]ookie:/);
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

  test('the link `pnpm start` prints is for its port and works once', () => {
    const link = newAccessLink(3456, { SOLDECK_ACCESS_DIR: folder });
    const ticket = /^http:\/\/127\.0\.0\.1:3456\/api\/access\?link=([A-Za-z0-9_-]{43})$/.exec(link)?.[1];
    expect(ticket, link).toBeTruthy();
    expect(useAccessLinkTicket(ticket!, folder)).toBe(true);
    expect(useAccessLinkTicket(ticket!, folder)).toBe(false);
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
    expect(useAccessLinkTicket(ticket!, folder)).toBe(true);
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
    expect(cookieCarriesKey(accessCookieHeader(serverKey), after)).toBe(false);
    expect(stdout).not.toContain(after);
  }, 60_000);

  test('an option it does not know is refused with the usage', async () => {
    const { code, stderr } = await command('--print-key');
    expect(code).toBe(2);
    expect(stderr).toContain('Usage: pnpm access-link');
    expect((await command('--cookie', '--reset')).code).toBe(2);
  }, 60_000);
});
