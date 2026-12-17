/**
 * POST /api/update/apply and /api/update/cancel (apps/web/src/update-api.ts): an update starts only for the newest
 * release the kept answer holds, named by its version (never a ref or a URL), and only when canUpdate is ok; it is
 * written as the state `requested` and a request for pnpm start. Cancel works only before Soldeck stops for it.
 * And GET /api/update/status shows the update, and why the button is off.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { setUpdateApiDependencies } from '../apps/web/src/update-api';
import { GET } from '../apps/web/src/app/api/update/status/route';
import { POST as APPLY } from '../apps/web/src/app/api/update/apply/route';
import { POST as CANCEL } from '../apps/web/src/app/api/update/cancel/route';
import type { InstallInfo } from '../scripts/soldeck/install-kind';
import type { SupervisorCheck, UpdateStatus } from '../scripts/soldeck/update-check';
import { cancelFile, readState, requestFile, writeState } from '../scripts/soldeck/updater/state.mjs';
import { accessCookie } from './access-cookie';

/** Runs right after the cancel file is written: pnpm start moving on at that moment. */
const race = vi.hoisted(() => ({ afterCancelWrite: null as null | (() => void) }));
vi.mock('../scripts/soldeck/updater/state.mjs', async importOriginal => {
  const real = await importOriginal<typeof import('../scripts/soldeck/updater/state.mjs')>();
  return {
    ...real,
    writeJsonAtomic: (file: string, value: unknown) => {
      real.writeJsonAtomic(file, value);
      if (file === real.cancelFile(rootDir)) race.afterCancelWrite?.();
    },
  };
});

const BASE = 'http://127.0.0.1:3999';
const official: InstallInfo = { kind: 'git-official', dirty: false, branch: 'main', head: 'abc', origin: 'https://github.com/psilly-billy/soldeck' };

let rootDir: string;
let install: InstallInfo;
let supervisor: SupervisorCheck;
let clock: Date;

const releases = (...tags: string[]) => new Response(JSON.stringify(tags.map(tag => ({
  tag_name: tag, draft: false, prerelease: tag.includes('-'), published_at: '2026-12-01T00:00:00Z', body: `About ${tag}`,
}))), { status: 200 });

function request(method: string, path: string, init: { body?: string; headers?: Record<string, string> } = {}) {
  return new Request(`${BASE}${path}`, {
    method, body: init.body, headers: { host: '127.0.0.1:3999', cookie: accessCookie(), ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
  });
}

const apply = (body: unknown, headers?: Record<string, string>) => APPLY(request('POST', '/api/update/apply', { body: typeof body === 'string' ? body : JSON.stringify(body), headers }));
const status = async () => (await (await GET(request('GET', '/api/update/status'))).json()) as UpdateStatus;

beforeEach(async () => {
  rootDir = mkdtempSync(join(tmpdir(), 'soldeck-update-apply-'));
  writeFileSync(join(rootDir, 'package.json'), JSON.stringify({ version: '0.1.0-alpha.1' }));
  install = official;
  supervisor = { ok: true };
  clock = new Date('2026-12-17T12:00:00Z');
  setUpdateApiDependencies({
    rootDir, env: {}, now: () => clock, inspect: async () => install, supervisor: () => supervisor,
    fetch: (async () => releases('v0.1.0-alpha.2')) as unknown as typeof globalThis.fetch,
  });
  // The kept answer: the release list, looked at once.
  expect((await status()).latest?.version).toBe('0.1.0-alpha.2');
});

afterEach(() => {
  race.afterCancelWrite = null;
  setUpdateApiDependencies(null);
  rmSync(rootDir, { recursive: true, force: true });
});

describe('POST /api/update/apply', () => {
  test('starts an update to the newest release: the state requested, and the request for pnpm start', async () => {
    expect((await status()).canUpdate).toEqual({ ok: true });
    const answer = await apply({ version: '0.1.0-alpha.2' });
    expect(answer.status).toBe(202);
    const body = await answer.json() as { state: { id: string; phase: string; from: string; to: string } };
    expect(body.state).toMatchObject({ phase: 'requested', from: '0.1.0-alpha.1', to: '0.1.0-alpha.2' });
    expect(JSON.parse(readFileSync(requestFile(rootDir), 'utf8'))).toEqual({ id: body.state.id, version: '0.1.0-alpha.2' });
    expect(readState(rootDir)).toMatchObject({ id: body.state.id, phase: 'requested' });
    // The status shows it, and the button is off while it runs.
    const after = await status();
    expect(after.state).toMatchObject({ phase: 'requested', to: '0.1.0-alpha.2' });
    expect(after.canUpdate).toEqual({ ok: false, reason: 'An update is running already.' });
    expect((await apply({ version: '0.1.0-alpha.2' })).status).toBe(409);
  });

  test('anything but the newest release, by its version, is refused: an older one, a ref, a URL', async () => {
    for (const version of ['0.1.0-alpha.1', 'main', 'refs/tags/v0.1.0-alpha.2', 'v0.1.0-alpha.2', 'https://example.com/soldeck.git']) {
      const answer = await apply({ version });
      expect(answer.status, version).toBe(409);
      expect(await answer.json()).toMatchObject({ code: 'not_latest' });
    }
    for (const body of [{}, { version: '0.1.0-alpha.2', ref: 'main' }, { version: 2 }, [], 'not json', { url: 'https://example.com' }]) {
      expect((await apply(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await APPLY(request('POST', '/api/update/apply'))).status).toBe(400);
    expect(readState(rootDir)).toBeNull();
  });

  test('refused with the plain reason when this copy cannot be updated from the app', async () => {
    const cases: [() => void, RegExp][] = [
      [() => { supervisor = { ok: false, reason: 'Soldeck can update itself only when it was started with pnpm start.' }; }, /started with pnpm start/],
      [() => { install = { ...official, dirty: true, changed: ['apps/web/src/page.tsx'] }; }, /apps\/web\/src\/page\.tsx/],
      [() => { install = { ...official, kind: 'git-fork', origin: 'https://github.com/someone/soldeck' }; }, /fork or a mirror/],
      [() => { install = { kind: 'archive', dirty: false, branch: null, head: null, origin: null }; }, /not cloned with git/],
    ];
    for (const [arrange, reason] of cases) {
      install = official;
      supervisor = { ok: true };
      arrange();
      setUpdateApiDependencies({
        rootDir, env: {}, now: () => clock, inspect: async () => install, supervisor: () => supervisor,
        fetch: (async () => releases('v0.1.0-alpha.2')) as unknown as typeof globalThis.fetch,
      });
      const answer = await apply({ version: '0.1.0-alpha.2' });
      expect(answer.status).toBe(409);
      expect(await answer.json()).toEqual({ code: 'cannot_update', error: expect.stringMatching(reason) });
    }
    expect(readState(rootDir)).toBeNull();
  });

  test('a release that must be installed by hand from this version is refused', async () => {
    setUpdateApiDependencies({
      rootDir, env: {}, now: () => new Date(clock.getTime() + 2 * 86_400_000), inspect: async () => install, supervisor: () => supervisor,
      fetch: (async () => new Response(JSON.stringify([{
        tag_name: 'v0.2.0', draft: false, prerelease: false, published_at: '2026-12-01T00:00:00Z', body: '<!-- soldeck.minAutoUpdateFrom: 0.1.5 -->\nBig changes.',
      }]), { status: 200 })) as unknown as typeof globalThis.fetch,
    });
    const now = await status();
    expect(now.latest?.version).toBe('0.2.0');
    expect(now.canUpdate).toEqual({ ok: false, reason: expect.stringMatching(/needs 0\.1\.5 or later first.*docs\/upgrading\.md/) });
    expect((await apply({ version: '0.2.0' })).status).toBe(409);
  });

  test('a request another site started is refused before anything is read', async () => {
    const answer = await apply({ version: '0.1.0-alpha.2' }, { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' });
    expect(answer.status).toBe(403);
    expect(readState(rootDir)).toBeNull();
  });
});

describe('POST /api/update/cancel', () => {
  test('cancels while the update is still being prepared', async () => {
    const started = await (await apply({ version: '0.1.0-alpha.2' })).json() as { state: { id: string } };
    const answer = await CANCEL(request('POST', '/api/update/cancel', { body: '{}' }));
    expect(answer.status).toBe(202);
    expect(JSON.parse(readFileSync(cancelFile(rootDir), 'utf8'))).toEqual({ id: started.state.id });
    expect(await answer.json()).toMatchObject({ state: { phase: 'requested' } });
  });

  test('refused when nothing runs, or once Soldeck is stopping for the update', async () => {
    const none = await CANCEL(request('POST', '/api/update/cancel'));
    expect(none.status).toBe(409);
    expect(await none.json()).toMatchObject({ code: 'not_cancellable', error: expect.stringMatching(/No update is running/) });
    const at = clock.toISOString();
    writeState(rootDir, { id: 'u1', phase: 'stopping', from: '0.1.0-alpha.1', to: '0.1.0-alpha.2', startedAt: at, updatedAt: at });
    const late = await CANCEL(request('POST', '/api/update/cancel'));
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: expect.stringMatching(/too far/) });
  });
});

test('a cancel written just as pnpm start moved past the last step it can be cancelled at is refused, and taken back', async () => {
  const started = await (await apply({ version: '0.1.0-alpha.2' })).json() as { state: { id: string } };
  race.afterCancelWrite = () => {
    const now = readState(rootDir)!;
    writeState(rootDir, { ...now, phase: 'backing_up' });
  };
  const answer = await CANCEL(request('POST', '/api/update/cancel'));
  expect(answer.status).toBe(409);
  expect(await answer.json()).toMatchObject({ code: 'not_cancellable', error: expect.stringMatching(/too far/) });
  expect(existsSync(cancelFile(rootDir))).toBe(false);
  expect(readState(rootDir)).toMatchObject({ id: started.state.id, phase: 'backing_up' });
});

describe('GET /api/update/status and the update', () => {
  test('a finished update is shown for a day, then no more', async () => {
    const at = clock.toISOString();
    writeState(rootDir, { id: 'u1', phase: 'done', from: '0.1.0-alpha.1', to: '0.1.0-alpha.2', startedAt: at, updatedAt: at, finishedAt: at, oldHead: 'x'.repeat(40) });
    const shown = await status();
    expect(shown.state).toEqual({ id: 'u1', phase: 'done', from: '0.1.0-alpha.1', to: '0.1.0-alpha.2', startedAt: at, updatedAt: at, finishedAt: at });
    clock = new Date(clock.getTime() + 25 * 60 * 60 * 1000);
    expect((await status()).state).toBeUndefined();
  });
});
