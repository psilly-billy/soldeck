import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { CHECK_NOW_INTERVAL_MS, setUpdateApiDependencies, STATUS_WAIT_MS } from '../apps/web/src/update-api';
import { GET } from '../apps/web/src/app/api/update/status/route';
import { POST } from '../apps/web/src/app/api/update/check/route';
import { RELEASES_URL, type UpdateStatus } from '../scripts/soldeck/update-check';
import type { InstallInfo } from '../scripts/soldeck/install-kind';
import { accessCookie } from './access-cookie';

const BASE = 'http://127.0.0.1:3999';
const official: InstallInfo = { kind: 'git-official', dirty: false, branch: 'main', head: 'abc', origin: 'https://github.com/psilly-billy/soldeck' };

let rootDir: string;
let clock: Date;
let sent: { url: string; body: unknown }[];
let answer: () => Promise<Response>;

const releases = (...tags: string[]) => new Response(JSON.stringify(tags.map(tag => ({
  tag_name: tag, draft: false, prerelease: tag.includes('-'), published_at: '2026-12-01T00:00:00Z', body: `About ${tag}`,
}))), { status: 200 });

function request(method: string, path: string, init: { body?: string; headers?: Record<string, string> } = {}) {
  return new Request(`${BASE}${path}`, {
    method, body: init.body, headers: { host: '127.0.0.1:3999', cookie: accessCookie(), ...init.headers },
  });
}

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'soldeck-update-api-'));
  writeFileSync(join(rootDir, 'package.json'), JSON.stringify({ version: '0.1.0-alpha.1' }));
  clock = new Date('2026-12-17T12:00:00Z');
  sent = [];
  answer = async () => releases('v0.1.0-alpha.2');
  setUpdateApiDependencies({
    rootDir, env: {}, now: () => clock, inspect: async () => official,
    fetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(url), body: init?.body });
      return answer();
    }) as typeof globalThis.fetch,
  });
});

afterEach(() => {
  setUpdateApiDependencies(null);
  rmSync(rootDir, { recursive: true, force: true });
});

describe('GET /api/update/status', () => {
  test('looks at GitHub when it has no answer yet, and answers the newer release', async () => {
    const response = await GET(request('GET', '/api/update/status'));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json() as UpdateStatus;
    expect(body).toMatchObject({
      enabled: true, current: '0.1.0-alpha.1', channel: 'prerelease', checkedAt: clock.toISOString(),
      latest: { version: '0.1.0-alpha.2', tag: 'v0.1.0-alpha.2', notes: 'About v0.1.0-alpha.2', url: 'https://github.com/psilly-billy/soldeck/releases/tag/v0.1.0-alpha.2' },
      canUpdate: { ok: false, reason: expect.stringMatching(/docs\/upgrading\.md/) },
    });
    expect(sent.map(entry => entry.url)).toEqual([RELEASES_URL]);
  });

  test('answers what is kept while the answer is less than a day old', async () => {
    await GET(request('GET', '/api/update/status'));
    clock = new Date(clock.getTime() + 60 * 60 * 1000);
    await GET(request('GET', '/api/update/status'));
    expect(sent).toHaveLength(1);
  });

  test('does not wait long for a slow GitHub: the look goes on and is kept for the next answer', async () => {
    let finish!: (response: Response) => void;
    answer = () => new Promise(resolve => { finish = resolve; });
    const began = Date.now();
    const first = await (await GET(request('GET', '/api/update/status'))).json() as UpdateStatus;
    expect(Date.now() - began).toBeGreaterThanOrEqual(STATUS_WAIT_MS - 50);
    expect(Date.now() - began).toBeLessThan(STATUS_WAIT_MS + 2_000);
    expect(first.latest).toBeUndefined();
    // Asked again while the look is still going: no second request.
    const again = GET(request('GET', '/api/update/status'));
    finish(releases('v0.1.0-alpha.2'));
    expect(((await (await again).json()) as UpdateStatus).latest?.version).toBe('0.1.0-alpha.2');
    expect(sent).toHaveLength(1);
  }, 10_000);

  test('turned off, it sends nothing', async () => {
    setUpdateApiDependencies({ rootDir, env: { SOLDECK_UPDATE_CHECK: 'off' }, now: () => clock, inspect: async () => official, fetch: () => Promise.reject(new Error('sent')) });
    const body = await (await GET(request('GET', '/api/update/status'))).json() as UpdateStatus;
    expect(body).toMatchObject({ enabled: false, current: '0.1.0-alpha.1' });
    expect((await (await POST(request('POST', '/api/update/check'))).json() as UpdateStatus).enabled).toBe(false);
  });

  test('a repository GitHub does not show is "could not check", with the kept answer', async () => {
    answer = async () => new Response('{"message":"Not Found"}', { status: 404 });
    const body = await (await GET(request('GET', '/api/update/status'))).json() as UpdateStatus;
    expect(body.error).toMatch(/could not be reached/);
    expect(body.latest).toBeUndefined();
  });

  test('needs the access key and this computer, like every route, but no Google sign-in', async () => {
    expect((await GET(new Request(`${BASE}/api/update/status`, { headers: { host: '127.0.0.1:3999' } }))).status).toBe(401);
    expect((await GET(request('GET', '/api/update/status', { headers: { host: 'evil.example' } }))).status).toBe(403);
    expect(sent).toEqual([]);
  });
});

describe('POST /api/update/check', () => {
  test('looks now, whatever the age of the answer, at most once a minute', async () => {
    await GET(request('GET', '/api/update/status'));
    answer = async () => releases('v0.1.0-alpha.3');
    const first = await (await POST(request('POST', '/api/update/check'))).json() as UpdateStatus;
    expect(first.latest?.version).toBe('0.1.0-alpha.3');
    expect(sent).toHaveLength(2);
    // Within the minute: what is kept, without asking again.
    answer = async () => releases('v0.1.0-alpha.4');
    clock = new Date(clock.getTime() + CHECK_NOW_INTERVAL_MS - 1_000);
    const second = await POST(request('POST', '/api/update/check'));
    expect(second.status).toBe(200);
    const secondBody = await second.json() as UpdateStatus;
    expect(secondBody.latest?.version).toBe('0.1.0-alpha.3');
    expect(secondBody.throttled).toBe(true);
    expect(first.throttled).toBeUndefined();
    expect(sent).toHaveLength(2);
    clock = new Date(clock.getTime() + 2_000);
    expect(((await (await POST(request('POST', '/api/update/check'))).json()) as UpdateStatus).latest?.version).toBe('0.1.0-alpha.4');
    expect(sent).toHaveLength(3);
  });

  test('the browser cannot choose what is asked or where', async () => {
    await POST(request('POST', '/api/update/check', {
      body: JSON.stringify({ url: 'https://evil.example/releases', version: '9.9.9', ref: 'main' }), headers: { 'content-type': 'application/json' },
    }));
    expect(sent.map(entry => entry.url)).toEqual([RELEASES_URL]);
    expect(sent[0]!.body).toBeUndefined();
  });

  test('is refused when another site starts it', async () => {
    const response = await POST(request('POST', '/api/update/check', { headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' } }));
    expect(response.status).toBe(403);
    expect(sent).toEqual([]);
  });
});

describe('a walk of every route that injects nothing', () => {
  test('never asks GitHub and never writes into the checkout', async () => {
    setUpdateApiDependencies(null);
    const body = await (await GET(request('GET', '/api/update/status'))).json() as UpdateStatus;
    expect(body.error).toMatch(/could not check for updates/);
    expect(body.current).toMatch(/^\d+\.\d+\.\d+/);
  });
});
