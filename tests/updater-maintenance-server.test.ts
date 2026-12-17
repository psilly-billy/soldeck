/**
 * What answers on Soldeck's address while an update has the app stopped (scripts/soldeck/updater/maintenance-server.mjs):
 * this computer only (loopback peer and Host), no request another site started, the status JSON only with the
 * browser's access cookie (checked against a SHA-256, never the key), the progress page under a CSP that allows
 * its own two blocks by hash, and 503 `updating` for everything else.
 */
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  cookieMatchesHash, isLoopbackHost, maintenanceHandler, maintenancePagePolicy, startMaintenanceServer,
} from '../scripts/soldeck/updater/maintenance-server.mjs';
import { MAINTENANCE_PAGE_HTML } from '../scripts/soldeck/updater/maintenance-page.mjs';

const KEY = 'the-access-key-of-this-user-0123456789abcdef';
const KEY_HASH = createHash('sha256').update(KEY).digest('hex');
const STATUS = { enabled: true, current: '0.1.0-alpha.1', channel: 'prerelease', canUpdate: { ok: false, reason: 'An update is running.' }, state: { id: 'u1', phase: 'installing' } };

let port: number;
let server: Awaited<ReturnType<typeof startMaintenanceServer>>;

async function freePort(): Promise<number> {
  return new Promise(resolve => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port: chosen } = probe.address() as { port: number };
      probe.close(() => resolve(chosen));
    });
  });
}

function ask(path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const sent = httpRequest({ host: '127.0.0.1', port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
    });
    sent.on('error', reject);
    sent.end();
  });
}

const cookie = `soldeck_access_${0}=x; soldeck_access=${KEY}`;
const sha = (text: string) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

beforeEach(async () => {
  port = await freePort();
  server = await startMaintenanceServer({ port, keyHash: KEY_HASH, html: MAINTENANCE_PAGE_HTML, readStatus: () => STATUS });
});

afterEach(async () => {
  await server?.close();
});

describe('the status JSON', () => {
  test('is answered with the access cookie, in the shape of the app\'s route, and never cached', async () => {
    const answer = await ask('/api/update/status', { cookie: `other=1; soldeck_access_${port}=${KEY}` });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual(STATUS);
    expect(answer.headers['cache-control']).toBe('no-store');
    expect(answer.headers['content-type']).toMatch(/application\/json/);
    expect((await ask('/api/update/status', { cookie })).status).toBe(200);
  });

  test('without the cookie, or with another key, it is refused', async () => {
    expect((await ask('/api/update/status')).status).toBe(401);
    expect((await ask('/api/update/status', { cookie: 'soldeck_access=guess' })).status).toBe(401);
    expect((await ask('/api/update/status', { cookie: `not_soldeck_access=${KEY}` })).status).toBe(401);
    // The hash itself is not the key.
    expect((await ask('/api/update/status', { cookie: `soldeck_access=${KEY_HASH}` })).status).toBe(401);
  });
});

describe('this computer only', () => {
  test('a Host that is not this computer\'s loopback address and port is refused', async () => {
    for (const host of ['evil.example', `evil.example:${port}`, `127.0.0.1:${port + 1}`, `192.168.1.5:${port}`, '127.0.0.1']) {
      expect((await ask('/api/update/status', { host, cookie })).status, host).toBe(403);
    }
    expect((await ask('/api/update/status', { host: `localhost:${port}`, cookie })).status).toBe(200);
    expect(isLoopbackHost(`[::1]:${port}`, port)).toBe(true);
  });

  test('a request another site started is refused; one the page or the user started is answered', async () => {
    expect((await ask('/api/update/status', { cookie, 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await ask('/api/update/status', { cookie, 'sec-fetch-site': 'same-site' })).status).toBe(403);
    expect((await ask('/api/update/status', { cookie, 'sec-fetch-site': 'same-origin' })).status).toBe(200);
    expect((await ask('/', { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' })).status).toBe(200);
  });

  test('a connection from another computer is refused', () => {
    const handler = maintenanceHandler({ port, keyHash: KEY_HASH, html: MAINTENANCE_PAGE_HTML, readStatus: () => STATUS });
    let status = 0;
    const response = { writeHead: (code: number) => { status = code; }, end: () => undefined };
    handler({ socket: { remoteAddress: '192.168.1.5' }, headers: { host: `127.0.0.1:${port}`, cookie }, method: 'GET', url: '/api/update/status' } as never, response as never);
    expect(status).toBe(403);
    handler({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { host: `127.0.0.1:${port}`, cookie }, method: 'GET', url: '/api/update/status' } as never, response as never);
    expect(status).toBe(200);
  });
});

describe('the progress page', () => {
  test('is the page, under a CSP that allows its one style and one script by hash, and requests to this address', async () => {
    const answer = await ask('/settings', { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
    expect(answer.status).toBe(200);
    expect(answer.body).toBe(MAINTENANCE_PAGE_HTML);
    const style = /<style>([\s\S]*?)<\/style>/.exec(MAINTENANCE_PAGE_HTML)![1]!;
    const script = /<script>([\s\S]*?)<\/script>/.exec(MAINTENANCE_PAGE_HTML)![1]!;
    const csp = String(answer.headers['content-security-policy']);
    expect(csp.split('; ')).toEqual(expect.arrayContaining([
      "default-src 'none'", `script-src ${sha(script)}`, `style-src ${sha(style)}`, "connect-src 'self'", "frame-ancestors 'none'",
    ]));
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval|https?:/);
    expect(answer.headers['cache-control']).toBe('no-store');
    // An old browser without Sec-Fetch-* headers is recognised by what it accepts.
    expect((await ask('/', { accept: 'text/html,application/xhtml+xml' })).status).toBe(200);
  });

  test('a page with more than one script or style block is not served loosely', () => {
    expect(() => maintenancePagePolicy('<style>a{}</style><script>1</script><script>2</script>')).toThrow();
    expect(() => maintenancePagePolicy('<style>a{}</style><script src="x.js"></script>')).toThrow();
    expect(() => maintenancePagePolicy('<style>a{}</style><script>1</script>')).not.toThrow();
  });
});

describe('everything else', () => {
  test('is 503 "updating": other methods, other API addresses, and requests that are not page loads', async () => {
    for (const [path, method, headers] of [
      ['/api/update/apply', 'POST', { cookie }], ['/api/update/status', 'POST', { cookie }], ['/api/health', 'GET', { cookie }],
      ['/favicon.ico', 'GET', { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' }], ['/', 'HEAD', {}], ['/', 'GET', {}],
    ] as const) {
      const answer = await ask(path, headers, method);
      expect(answer.status, `${method} ${path}`).toBe(503);
      if (method !== 'HEAD') expect(JSON.parse(answer.body)).toMatchObject({ code: 'updating' });
    }
  });

  test('closing it frees the port at once, open connections included', async () => {
    await ask('/api/update/status', { cookie, connection: 'keep-alive' });
    await server.close();
    const again = await startMaintenanceServer({ port, keyHash: KEY_HASH, html: MAINTENANCE_PAGE_HTML, readStatus: () => STATUS, bindTimeoutMs: 0 });
    await again.close();
  });
});

test('the cookie check compares hashes of every access cookie sent, and refuses a malformed hash', () => {
  expect(cookieMatchesHash(`soldeck_access=${KEY}`, KEY_HASH)).toBe(true);
  expect(cookieMatchesHash(`soldeck_access_3000=nope; soldeck_access_3001=${KEY}`, KEY_HASH)).toBe(true);
  expect(cookieMatchesHash(`soldeck_access=${KEY}`, 'not-a-hash')).toBe(false);
  expect(cookieMatchesHash(`soldeck_access=${KEY}`, '')).toBe(false);
  expect(cookieMatchesHash(undefined, KEY_HASH)).toBe(false);
});
