import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  capNotes, getUpdateStatus, NOTES_LIMIT_BYTES, pickLatestRelease, readUpdateCheck, refreshUpdateCheck, RELEASES_URL,
  updateChannel, updateCheckEnabled, updateCheckFile, updateNoticeLines, USER_AGENT, type UpdateStatus,
} from '../scripts/soldeck/update-check';
import type { InstallInfo } from '../scripts/soldeck/install-kind';
import { checkForUpdate } from '../scripts/soldeck/checks';

const HOUR = 60 * 60 * 1000;
const official: InstallInfo = { kind: 'git-official', dirty: false, branch: 'main', head: 'abc', origin: 'https://github.com/psilly-billy/soldeck.git' };

function release(tag: string, extra: Record<string, unknown> = {}) {
  return {
    tag_name: tag, draft: false, prerelease: tag.includes('-'), published_at: '2026-12-01T10:00:00Z', body: `Notes of ${tag}`,
    html_url: 'https://evil.example/elsewhere', ...extra,
  };
}

interface Sent { url: string; headers: Record<string, string> }

/** A fetch that answers from a list, one answer per call, and notes what was sent. */
function fakeFetch(answers: Array<Response | Error>) {
  const sent: Sent[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    const next = answers.shift();
    if (!next) throw new Error('no more answers');
    if (next instanceof Error) throw next;
    return next;
  }) as typeof globalThis.fetch;
  return { fetch, sent };
}

const json = (value: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status: 200, headers });

let rootDir: string;
let clock: Date;
const now = () => clock;

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'soldeck-update-'));
  writeFileSync(join(rootDir, 'package.json'), JSON.stringify({ name: 'soldeck', version: '0.1.0-alpha.1' }));
  clock = new Date('2026-12-17T12:00:00Z');
});
afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

const status = (fetch: typeof globalThis.fetch, env: Record<string, string> = {}, refresh: 'never' | 'if-due' | 'force' = 'if-due') =>
  getUpdateStatus({ rootDir, env, fetch, now, refresh, install: official });

describe('the settings', () => {
  test('SOLDECK_UPDATE_CHECK is read like SOLDECK_AUTO_BACKUP: only off/0/false/no turn it off', () => {
    for (const value of [undefined, '', 'on', '1', 'yes', 'whatever']) expect(updateCheckEnabled({ SOLDECK_UPDATE_CHECK: value }), String(value)).toBe(true);
    for (const value of ['off', 'OFF', ' 0 ', 'false', 'No']) expect(updateCheckEnabled({ SOLDECK_UPDATE_CHECK: value }), value).toBe(false);
  });

  test('the channel follows the installed version unless SOLDECK_UPDATE_CHANNEL says otherwise', () => {
    expect(updateChannel({}, '0.1.0-alpha.1')).toBe('prerelease');
    expect(updateChannel({}, '1.0.0')).toBe('stable');
    expect(updateChannel({ SOLDECK_UPDATE_CHANNEL: 'Stable' }, '0.1.0-alpha.1')).toBe('stable');
    expect(updateChannel({ SOLDECK_UPDATE_CHANNEL: 'prerelease' }, '1.0.0')).toBe('prerelease');
    expect(updateChannel({ SOLDECK_UPDATE_CHANNEL: 'nightly' }, '1.0.0')).toBe('stable');
  });
});

describe('picking the release', () => {
  const list = [
    release('v0.1.0-alpha.2'), release('v0.1.0-alpha.10'), release('v0.1.0-beta.1', { draft: true }),
    release('v9.9.9-rc'), release('v0.2.0', { draft: true }), release('0.3.0'), release('v0.4'), release('latest'),
    release('v0.1.1'), release('v1.0.0', { prerelease: true }),
  ];

  test('drafts and tags that are not release tags are never picked', () => {
    expect(pickLatestRelease(list.slice(0, 3), '0.1.0-alpha.1', 'prerelease')?.version).toBe('0.1.0-alpha.10');
    expect(pickLatestRelease([release('v0.2.0', { draft: true }), release('0.3.0'), release('v0.4')], '0.1.0', 'prerelease')).toBeNull();
  });

  test('the stable channel skips prereleases, by tag and by GitHub\'s mark', () => {
    expect(pickLatestRelease(list, '0.1.0', 'stable')?.version).toBe('0.1.1');
    expect(pickLatestRelease(list, '0.1.0', 'prerelease')?.version).toBe('9.9.9-rc');
  });

  test('only a newer release counts', () => {
    expect(pickLatestRelease(list, '0.1.1', 'stable')).toBeNull();
    expect(pickLatestRelease(list, '99.0.0', 'prerelease')).toBeNull();
    expect(pickLatestRelease(list, 'garbage', 'prerelease')).toBeNull();
  });

  test('the release page is built from the tag, never taken from the answer', () => {
    expect(pickLatestRelease(list, '0.1.0', 'stable')?.url).toBe('https://github.com/psilly-billy/soldeck/releases/tag/v0.1.1');
  });

  test('notes are cut at 20 KB on a character boundary', () => {
    const long = 'é'.repeat(NOTES_LIMIT_BYTES);
    const cut = capNotes(long);
    expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(NOTES_LIMIT_BYTES);
    expect(cut).not.toContain('\uFFFD');
    expect(cut).toMatch(/read the rest on GitHub/);
    expect(capNotes('short')).toBe('short');
    const picked = pickLatestRelease([release('v0.2.0', { body: 'x'.repeat(100_000) })], '0.1.0', 'stable');
    expect(Buffer.byteLength(picked!.notes, 'utf8')).toBeLessThanOrEqual(NOTES_LIMIT_BYTES);
  });
});

describe('asking GitHub', () => {
  test('one plain GET to the fixed address, with no identifying header or parameter', async () => {
    const { fetch, sent } = fakeFetch([json([release('v0.1.0-alpha.2')], { etag: '"one"' })]);
    const result = await status(fetch);
    expect(result.latest).toMatchObject({ version: '0.1.0-alpha.2', tag: 'v0.1.0-alpha.2', notes: 'Notes of v0.1.0-alpha.2' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(RELEASES_URL);
    expect(new URL(sent[0]!.url).search).toBe('?per_page=20');
    expect(Object.keys(sent[0]!.headers).sort()).toEqual(['accept', 'user-agent']);
    expect(sent[0]!.headers['user-agent']).toBe(USER_AGENT);
    expect(JSON.stringify(sent)).not.toContain('0.1.0-alpha.1');
    expect(JSON.stringify(sent)).not.toMatch(/install|token|authorization|cookie/i);
  });

  test('the address cannot be changed by a setting', async () => {
    const { fetch, sent } = fakeFetch([json([])]);
    await getUpdateStatus({
      rootDir, now, refresh: 'force', install: official, fetch,
      env: { SOLDECK_UPDATE_URL: 'https://evil.example', SOLDECK_GITHUB_APP_BASE_URL: 'https://evil.example', HTTPS_PROXY: '' },
    });
    expect(sent[0]!.url).toBe(RELEASES_URL);
  });

  test('turned off, nothing is sent and nothing is shown', async () => {
    const { fetch, sent } = fakeFetch([json([release('v9.0.0')])]);
    const result = await status(fetch, { SOLDECK_UPDATE_CHECK: 'off' }, 'force');
    expect(sent).toEqual([]);
    expect(result).toMatchObject({ enabled: false, current: '0.1.0-alpha.1' });
    expect(result.latest).toBeUndefined();
    expect(updateNoticeLines(result)).toEqual([]);
    expect(existsSync(updateCheckFile(rootDir))).toBe(false);
  });

  test('keeps the answer, sends its ETag back, and takes "not changed" as a fresh check', async () => {
    const { fetch, sent } = fakeFetch([
      json([release('v0.1.0-alpha.2')], { etag: '"one"' }),
      new Response(null, { status: 304, headers: { etag: '"one"' } }),
    ]);
    await status(fetch);
    // Within a day: no request.
    clock = new Date(clock.getTime() + 23 * HOUR);
    await status(fetch);
    expect(sent).toHaveLength(1);
    // After a day: one, conditional.
    clock = new Date(clock.getTime() + 2 * HOUR);
    const result = await status(fetch);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.headers['if-none-match']).toBe('"one"');
    expect(result.latest?.version).toBe('0.1.0-alpha.2');
    expect(result.checkedAt).toBe(clock.toISOString());
    expect(readUpdateCheck(rootDir)?.etag).toBe('"one"');
  });

  test('after a failure it waits an hour and keeps the last good answer', async () => {
    const { fetch, sent } = fakeFetch([
      json([release('v0.1.0-alpha.2')]), new TypeError('fetch failed'), json([release('v0.1.0-alpha.3')]),
    ]);
    await status(fetch);
    const firstCheck = clock.toISOString();
    clock = new Date(clock.getTime() + 25 * HOUR);
    const failed = await status(fetch);
    expect(failed.error).toMatch(/could not check for updates: GitHub could not be reached/);
    expect(failed.latest?.version).toBe('0.1.0-alpha.2');
    expect(failed.checkedAt).toBe(firstCheck);
    clock = new Date(clock.getTime() + 59 * 60 * 1000);
    await status(fetch);
    expect(sent).toHaveLength(2);
    clock = new Date(clock.getTime() + 2 * 60 * 1000);
    const recovered = await status(fetch);
    expect(sent).toHaveLength(3);
    expect(recovered.error).toBeUndefined();
    expect(recovered.latest?.version).toBe('0.1.0-alpha.3');
  });

  test('a 404 says the release list could not be reached, in words that fit a repository that is not public yet', async () => {
    const result = await status(fakeFetch([new Response('{"message":"Not Found"}', { status: 404 })]).fetch);
    expect(result.error).toMatch(/release list of github\.com\/psilly-billy\/soldeck could not be reached/);
    expect(result.error).toMatch(/may not be public yet/);
    expect(result.latest).toBeUndefined();
  });

  test('after "not found" the next look waits six hours, not one', async () => {
    const { fetch, sent } = fakeFetch([new Response('{}', { status: 404 }), json([release('v0.1.0-alpha.2')])]);
    await status(fetch);
    clock = new Date(clock.getTime() + 5 * HOUR);
    expect((await status(fetch)).error).toMatch(/not found/);
    expect(sent).toHaveLength(1);
    clock = new Date(clock.getTime() + HOUR + 1_000);
    const recovered = await status(fetch);
    expect(sent).toHaveLength(2);
    expect(recovered.error).toBeUndefined();
    expect(readUpdateCheck(rootDir)?.retryAt).toBeUndefined();
  });

  test('an answer that cannot be written is kept in memory, with its wait, so GitHub is not asked each time', async () => {
    // A file where the folder should be: nothing can be written under .local/update.
    mkdirSync(join(rootDir, '.local'), { recursive: true });
    writeFileSync(join(rootDir, '.local', 'update'), 'not a folder');
    const { fetch, sent } = fakeFetch([json([release('v0.1.0-alpha.2')]), new TypeError('offline'), json([])]);
    const first = await status(fetch);
    expect(first.latest?.version).toBe('0.1.0-alpha.2');
    expect(first.checkedAt).toBe(clock.toISOString());
    await status(fetch);
    await status(fetch);
    expect(sent).toHaveLength(1);
    // The failure's wait counts too.
    clock = new Date(clock.getTime() + 25 * HOUR);
    expect((await status(fetch)).error).toMatch(/could not be reached/);
    clock = new Date(clock.getTime() + 30 * 60 * 1000);
    await status(fetch);
    expect(sent).toHaveLength(2);
  });

  test('a malformed answer is an error, not a crash', async () => {
    for (const answer of [new Response('<html>', { status: 200 }), json({ message: 'hello' }), json('text')]) {
      rmSync(join(rootDir, '.local'), { recursive: true, force: true });
      const result = await status(fakeFetch([answer]).fetch);
      expect(result.error).toMatch(/answer was not a list of releases/);
    }
  });

  test('a request that does not answer in time is given up', async () => {
    const hanging = ((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as typeof globalThis.fetch;
    const began = Date.now();
    const result = await getUpdateStatus({ rootDir, env: {}, fetch: hanging, now, refresh: 'force', install: official, timeoutMs: 50 });
    expect(Date.now() - began).toBeLessThan(2_000);
    expect(result.error).toMatch(/no answer within/);
  });

  test('concurrent looks in one process share one request', async () => {
    let calls = 0;
    let release0!: (response: Response) => void;
    const fetch = (() => {
      calls++;
      return new Promise<Response>(resolve => { release0 = resolve; });
    }) as typeof globalThis.fetch;
    const looks = [refreshUpdateCheck({ rootDir, env: {}, fetch, now }), refreshUpdateCheck({ rootDir, env: {}, fetch, now, force: true })];
    release0(json([release('v0.1.0-alpha.2')]));
    const [a, b] = await Promise.all(looks);
    expect(calls).toBe(1);
    expect(a).toBe(b);
  });

  test('the answer is kept whole in .local/update, and a damaged file is ignored', async () => {
    await status(fakeFetch([json([release('v0.1.0-alpha.2'), release('v0.1.0-alpha.3', { draft: true })])]).fetch);
    const file = updateCheckFile(rootDir);
    expect(file).toBe(join(rootDir, '.local', 'update', 'check.json'));
    expect(readdirSync(join(rootDir, '.local', 'update'))).toEqual(['check.json']);
    const kept = JSON.parse(readFileSync(file, 'utf8')) as { releases: { tag: string }[] };
    expect(kept.releases.map(entry => entry.tag)).toEqual(['v0.1.0-alpha.2']);
    writeFileSync(file, '{ not json');
    expect(readUpdateCheck(rootDir)).toBeNull();
    mkdirSync(join(rootDir, '.local', 'update'), { recursive: true });
    writeFileSync(file, JSON.stringify({ releases: [{ tag: 'v1.0.0; rm -rf', notes: 1 }, { tag: 'v0.2.0', notes: 'ok' }], error: 7 }));
    expect(readUpdateCheck(rootDir)).toEqual({ releases: [expect.objectContaining({ tag: 'v0.2.0', notes: 'ok' })] });
  });

  test('an update of this folder is seen at once: the kept list is compared with the version installed now', async () => {
    await status(fakeFetch([json([release('v0.1.0-alpha.2')])]).fetch);
    writeFileSync(join(rootDir, 'package.json'), JSON.stringify({ version: '0.1.0-alpha.2' }));
    const result = await status(fakeFetch([]).fetch, {}, 'never');
    expect(result.current).toBe('0.1.0-alpha.2');
    expect(result.latest).toBeUndefined();
  });
});

describe('what is shown', () => {
  test('one line when a newer release is out, none otherwise', () => {
    const base: UpdateStatus = { enabled: true, current: '0.1.0-alpha.1', channel: 'prerelease', canUpdate: { ok: false } };
    expect(updateNoticeLines(base)).toEqual([]);
    expect(updateNoticeLines({ ...base, latest: { version: '0.1.0-alpha.2', tag: 'v0.1.0-alpha.2', publishedAt: '', notes: '', url: '' } }))
      .toEqual(['Update available: Soldeck 0.1.0-alpha.2 (this copy is 0.1.0-alpha.1). See Soldeck settings → Updates, or docs/upgrading.md.']);
  });

  test('updating from the app is offered only to a clean official clone run by pnpm start, with a sentence for each other case', async () => {
    const fetch = fakeFetch([json([])]).fetch;
    const official0 = await getUpdateStatus({ rootDir, env: {}, fetch, now, install: official });
    expect(official0.canUpdate).toEqual({ ok: false, reason: expect.stringMatching(/started with pnpm start.*docs\/upgrading\.md/) });
    const archive = await getUpdateStatus({ rootDir, env: {}, now, install: { kind: 'archive', dirty: false, branch: null, head: null, origin: null } });
    expect(archive.canUpdate.reason).toMatch(/not cloned with git/);
    const fork = await getUpdateStatus({ rootDir, env: {}, now, install: { ...official, kind: 'git-fork', origin: 'https://github.com/someone/soldeck' } });
    expect(fork.canUpdate.reason).toMatch(/fork or a mirror/);
  });

  test('a version that cannot be read is said plainly, and nothing is asked', async () => {
    writeFileSync(join(rootDir, 'package.json'), JSON.stringify({ version: 'next' }));
    const { fetch, sent } = fakeFetch([json([release('v9.0.0')])]);
    const result = await status(fetch, {}, 'force');
    expect(sent).toEqual([]);
    expect(result.error).toMatch(/could not read its own version/);
  });

  test('pnpm doctor and pnpm start do not run git for a reason they do not show', async () => {
    const result = await getUpdateStatus({ rootDir, env: {}, now, install: 'skip' });
    expect(result.canUpdate).toEqual({ ok: false });
    const sources = ['checks.ts', 'start.ts'].map(name => readFileSync(join(__dirname, '..', 'scripts', 'soldeck', name), 'utf8'));
    expect(sources[0]).toContain("install: 'skip', ...options");
    expect(sources[1]).toContain("getUpdateStatus({ rootDir, env, refresh: 'if-due', install: 'skip' })");
  });

  test('pnpm doctor warns about a newer release and never fails for the check', async () => {
    const newer = await checkForUpdate(rootDir, {}, { fetch: fakeFetch([json([release('v0.1.0-alpha.2')])]).fetch, now, install: official });
    expect(newer).toEqual({ title: 'Updates', status: 'warn', detail: expect.stringMatching(/^Update available: 0\.1\.0-alpha\.2 .*\. See Soldeck settings → Updates or docs\/upgrading\.md$/) });
    clock = new Date(clock.getTime() + 25 * HOUR);
    const offline = await checkForUpdate(rootDir, {}, { fetch: fakeFetch([new TypeError('offline')]).fetch, now, install: official });
    // The last good answer still counts.
    expect(offline.status).toBe('warn');
    rmSync(join(rootDir, '.local'), { recursive: true, force: true });
    const failing = await checkForUpdate(rootDir, {}, { fetch: fakeFetch([new TypeError('offline')]).fetch, now, install: official });
    expect(failing.status).toBe('skip');
    expect(await checkForUpdate(rootDir, { SOLDECK_UPDATE_CHECK: 'off' })).toMatchObject({ status: 'skip', detail: expect.stringMatching(/off/) });
    const upToDate = await checkForUpdate(rootDir, {}, { fetch: fakeFetch([json([])]).fetch, now: () => new Date(clock.getTime() + 2 * HOUR), install: official });
    expect(upToDate.status).toBe('pass');
  });

  test('pnpm doctor shows the check, and pnpm start looks once it is ready, without waiting for it', () => {
    const doctor = readFileSync(join(__dirname, '..', 'scripts', 'soldeck', 'doctor.ts'), 'utf8');
    expect(doctor).toContain('show(await checkForUpdate(rootDir, env));');
    const start = readFileSync(join(__dirname, '..', 'scripts', 'soldeck', 'start.ts'), 'utf8').replace(/\r\n/g, '\n');
    expect(start).toMatch(/Soldeck is ready: \$\{await openLines\(\)\}\\n`\);\n {4}announceUpdate\(\);/);
    const announce = start.slice(start.indexOf('function announceUpdate'), start.indexOf('// Tell the user when the app is actually up'));
    expect(announce).toContain('if (!updateCheckEnabled(env)) return;');
    expect(announce).not.toMatch(/\bawait\b/);
    expect(announce).toContain('.catch(() => undefined)');
  });
});
