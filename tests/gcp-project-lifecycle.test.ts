/**
 * The adapter behind "Delete project" and "Restore project": which calls it sends to Google and how
 * it reads the answers. Google is simulated; nothing leaves the process.
 */
import { describe, expect, test } from 'vitest';
import { isProjectLifecycleRefused } from '../packages/core/src/project-deletion';
import { GcpApiError } from '../apps/worker/src/gcp-ops-adapter';
import { GcpProjectLifecycleAdapter } from '../apps/worker/src/gcp-project-lifecycle';

const PROJECT = 'example-project';
const CRM = 'https://cloudresourcemanager.googleapis.com';

type Answer = unknown | Error | ((init: RequestInit) => unknown);

function adapter(answers: Record<string, Answer | Answer[]>, options: { pollTimeoutMs?: number; now?: () => number } = {}) {
  const calls: { key: string; quotaProject: string | null; body: unknown }[] = [];
  const sleeps: number[] = [];
  const lifecycle = new GcpProjectLifecycleAdapter({
    pollIntervalMs: 250,
    sleep: async ms => { sleeps.push(ms); },
    ...options,
    tokens: {
      async requestJson<T>(quotaProject: string | null, url: string, init: RequestInit = {}): Promise<T> {
        const key = `${init.method ?? 'GET'} ${url.replace(CRM, '')}`;
        calls.push({ key, quotaProject, body: init.body ? JSON.parse(String(init.body)) : undefined });
        const scripted = answers[key];
        if (scripted === undefined) throw new Error(`Simulated Google has no answer for ${key}`);
        const answer = Array.isArray(scripted) ? (scripted.length > 1 ? scripted.shift() : scripted[0]) : scripted;
        if (answer instanceof Error) throw answer;
        return (typeof answer === 'function' ? (answer as (init: RequestInit) => unknown)(init) : answer) as T;
      },
    },
  });
  return { lifecycle, calls, sleeps, sent: () => calls.map(call => call.key) };
}

const refusalOf = async (run: Promise<unknown>) => {
  const error = await run.then(() => null, caught => caught);
  expect(isProjectLifecycleRefused(error)).toBe(true);
  return error as { kind: string; status: number; message: string };
};

describe('deleting', () => {
  test('sends one DELETE for exactly that project, names no quota project, and follows the operation', async () => {
    const { lifecycle, calls, sleeps, sent } = adapter({
      [`DELETE /v3/projects/${PROJECT}`]: { name: 'operations/dp.1', done: false },
      'GET /v3/operations/dp.1': [{ done: false }, { done: true }],
    });
    await lifecycle.deleteProject(PROJECT);
    expect(sent()).toEqual([`DELETE /v3/projects/${PROJECT}`, 'GET /v3/operations/dp.1', 'GET /v3/operations/dp.1']);
    expect(calls.every(call => call.quotaProject === null)).toBe(true);
    expect(sleeps).toEqual([250, 250]);
  });

  test('refuses anything that is not a project ID before a call is made', async () => {
    const { lifecycle, calls } = adapter({});
    for (const bad of ['', 'Example', 'a/b', 'example-project/../other', 'x', `${PROJECT}:undelete`, 'projects/example-project']) {
      expect((await refusalOf(lifecycle.deleteProject(bad))).message).toBe('That is not a Google Cloud project ID.');
      await refusalOf(lifecycle.restoreProject(bad));
      expect(await lifecycle.readProject(bad)).toEqual({ state: 'UNKNOWN', deleteTime: null });
      expect(await lifecycle.canRestore(bad)).toBeNull();
    }
    expect(calls).toEqual([]);
  });

  test('says in plain words why Google refused: no permission, a lien, an organisation policy, not active, no answer', async () => {
    const refused = async (error: Error) => refusalOf(adapter({ [`DELETE /v3/projects/${PROJECT}`]: error }).lifecycle.deleteProject(PROJECT));
    const denied = await refused(new GcpApiError("Your Google account doesn't have resourcemanager.projects.delete in example-project.", 403, 'x'));
    expect(denied).toMatchObject({ kind: 'permission', status: 403, message: "Your Google account doesn't have resourcemanager.projects.delete in example-project." });
    const lien = await refused(new GcpApiError('A lien to prevent deletion was placed on the project by [xpn.googleapis.com].', 400, 'x'));
    expect(lien.kind).toBe('lien');
    expect(lien.message).toContain('Remove the lien in Google Cloud first.');
    expect((await refused(new GcpApiError('Constraint constraints/compute.restrictXpnProjectLienRemoval violated.', 400, 'x'))).kind).toBe('org_policy');
    expect((await refused(new GcpApiError('Project is not active.', 400, 'x'))).kind).toBe('not_active');
    expect(await refused(new GcpApiError('backend error', 503, 'x'))).toMatchObject({ kind: 'unavailable', status: 503 });
    expect(await refused(new TypeError('fetch failed'))).toMatchObject({ kind: 'unavailable', status: 503 });
  });

  test('an error inside the finished operation is a refusal too', async () => {
    const { lifecycle } = adapter({ [`DELETE /v3/projects/${PROJECT}`]: { name: 'operations/dp.2', done: true, error: { code: 7, message: 'Permission denied.' } } });
    expect((await refusalOf(lifecycle.deleteProject(PROJECT))).kind).toBe('permission');
  });

  test('is never sent twice: an operation that cannot be followed ends quietly, and the caller reads the state', async () => {
    let clock = 0;
    const { lifecycle, sent } = adapter({
      [`DELETE /v3/projects/${PROJECT}`]: { name: 'operations/dp.3', done: false },
      'GET /v3/operations/dp.3': new GcpApiError('backend error', 503, 'x'),
    }, { now: () => clock });
    await lifecycle.deleteProject(PROJECT);
    expect(sent().filter(key => key.startsWith('DELETE'))).toHaveLength(1);
    expect(sent().filter(key => key.startsWith('GET'))).toHaveLength(5);
    // The same when Google's operation takes longer than Soldeck waits.
    const slow = adapter({
      [`DELETE /v3/projects/${PROJECT}`]: { name: 'operations/dp.4', done: false },
      'GET /v3/operations/dp.4': () => { clock += 40_000; return { done: false }; },
    }, { now: () => clock, pollTimeoutMs: 60_000 });
    await slow.lifecycle.deleteProject(PROJECT);
    expect(slow.sent()).toEqual([`DELETE /v3/projects/${PROJECT}`, 'GET /v3/operations/dp.4', 'GET /v3/operations/dp.4']);
  });
});

describe('restoring', () => {
  test('sends one POST :undelete for exactly that project', async () => {
    const { lifecycle, calls } = adapter({ [`POST /v3/projects/${PROJECT}:undelete`]: { name: 'operations/ud.1', done: true } });
    await lifecycle.restoreProject(PROJECT);
    expect(calls).toEqual([{ key: `POST /v3/projects/${PROJECT}:undelete`, quotaProject: null, body: {} }]);
  });

  test('a project Google no longer has cannot be restored, and Soldeck says so', async () => {
    const { lifecycle } = adapter({ [`POST /v3/projects/${PROJECT}:undelete`]: new GcpApiError('Project not found.', 404, 'x') });
    const refused = await refusalOf(lifecycle.restoreProject(PROJECT));
    expect(refused).toMatchObject({ kind: 'not_restorable', status: 409 });
    expect(refused.message).toContain('It may already be deleted for good.');
  });

  test('asks whether the account may restore, and says "unknown" when Google cannot be asked', async () => {
    const key = `POST /v3/projects/${PROJECT}:testIamPermissions`;
    const allowed = adapter({ [key]: { permissions: ['resourcemanager.projects.undelete'] } });
    expect(await allowed.lifecycle.canRestore(PROJECT)).toBe(true);
    expect(allowed.calls[0]!.body).toEqual({ permissions: ['resourcemanager.projects.undelete'] });
    expect(await adapter({ [key]: {} }).lifecycle.canRestore(PROJECT)).toBe(false);
    expect(await adapter({ [key]: new GcpApiError('backend error', 503, 'x') }).lifecycle.canRestore(PROJECT)).toBeNull();
  });
});

describe('reading the state', () => {
  const key = `GET /v3/projects/${PROJECT}`;
  test('active, deleted with its time, not visible, and unknown', async () => {
    expect(await adapter({ [key]: { projectId: PROJECT, state: 'ACTIVE' } }).lifecycle.readProject(PROJECT)).toEqual({ state: 'ACTIVE', deleteTime: null });
    expect(await adapter({ [key]: { projectId: PROJECT, state: 'DELETE_REQUESTED', deleteTime: '2026-12-01T10:00:00Z' } }).lifecycle.readProject(PROJECT))
      .toEqual({ state: 'DELETE_REQUESTED', deleteTime: '2026-12-01T10:00:00Z' });
    for (const status of [403, 404]) {
      expect(await adapter({ [key]: new GcpApiError('no', status, 'x') }).lifecycle.readProject(PROJECT)).toEqual({ state: 'NOT_VISIBLE', deleteTime: null });
    }
    expect(await adapter({ [key]: new GcpApiError('backend error', 503, 'x') }).lifecycle.readProject(PROJECT)).toEqual({ state: 'UNKNOWN', deleteTime: null });
    expect(await adapter({ [key]: new TypeError('fetch failed') }).lifecycle.readProject(PROJECT)).toEqual({ state: 'UNKNOWN', deleteTime: null });
    // An answer about another project is not an answer.
    expect(await adapter({ [key]: { projectId: 'example-other', state: 'ACTIVE' } }).lifecycle.readProject(PROJECT)).toEqual({ state: 'UNKNOWN', deleteTime: null });
  });
});
