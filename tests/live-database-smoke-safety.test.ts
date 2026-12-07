import { describe, expect, test, vi } from 'vitest';
import defaultVitestConfig from '../vitest.config';
import liveVitestConfig from '../vitest.live.config';
import {
  ALLOWED_LIVE_INSTANCE,
  ALLOWED_LIVE_PROJECT_ID,
  ALLOWED_LIVE_REGION,
  ALLOWED_LIVE_TARGET_ID,
  assertLiveSmokeScope,
  createLiveSmokeFetchGuard,
  LiveSmokeOperationTracker,
} from './smoke/live-database-guard';

describe('Live database smoke safety & isolation guardrails', () => {
  test('default vitest config explicitly excludes tests/smoke/** while vitest.live.config.ts includes it', () => {
    const defaultExclude = (defaultVitestConfig.test?.exclude ?? []) as string[];
    expect(defaultExclude).toContain('tests/smoke/**');

    const liveInclude = (liveVitestConfig.test?.include ?? []) as string[];
    expect(liveInclude).toContain('tests/smoke/**/*.smoke.test.ts');
  });

  test('assertLiveSmokeScope rejects any project, region, instance, or target outside example-sandbox-project / test-db', () => {
    expect(() =>
      assertLiveSmokeScope({
        projectId: ALLOWED_LIVE_PROJECT_ID,
        region: ALLOWED_LIVE_REGION,
        instanceName: ALLOWED_LIVE_INSTANCE,
        targetId: ALLOWED_LIVE_TARGET_ID,
      }),
    ).not.toThrow();

    expect(() =>
      assertLiveSmokeScope({
        projectId: 'other-project-123456',
        region: ALLOWED_LIVE_REGION,
        instanceName: ALLOWED_LIVE_INSTANCE,
        targetId: ALLOWED_LIVE_TARGET_ID,
      }),
    ).toThrow(ALLOWED_LIVE_PROJECT_ID);

    expect(() =>
      assertLiveSmokeScope({
        projectId: ALLOWED_LIVE_PROJECT_ID,
        region: 'us-central1',
        instanceName: ALLOWED_LIVE_INSTANCE,
        targetId: ALLOWED_LIVE_TARGET_ID,
      }),
    ).toThrow(ALLOWED_LIVE_REGION);

    expect(() =>
      assertLiveSmokeScope({
        projectId: ALLOWED_LIVE_PROJECT_ID,
        region: ALLOWED_LIVE_REGION,
        instanceName: 'prod-db',
        targetId: ALLOWED_LIVE_TARGET_ID,
      }),
    ).toThrow(ALLOWED_LIVE_INSTANCE);

    expect(() =>
      assertLiveSmokeScope({
        projectId: ALLOWED_LIVE_PROJECT_ID,
        region: ALLOWED_LIVE_REGION,
        instanceName: ALLOWED_LIVE_INSTANCE,
        targetId: '00000000-0000-4000-8000-000000000099',
      }),
    ).toThrow(ALLOWED_LIVE_TARGET_ID);
  });

  test('HTTP transport guard permits only read-only probes, permission checks, and exact ephemeral DB/user mutations on test-db', async () => {
    const baseFetch = vi.fn(async () => Response.json({ ok: true }));
    const scope = {
      projectId: ALLOWED_LIVE_PROJECT_ID,
      region: ALLOWED_LIVE_REGION,
      instanceName: ALLOWED_LIVE_INSTANCE,
      targetId: ALLOWED_LIVE_TARGET_ID,
      ephemeralDbName: 'soldeck_smoke_a1b2c3d4',
      ephemeralUserName: 'soldeck_smoke_e5f60718',
    };
    const guarded = createLiveSmokeFetchGuard(baseFetch, scope);

    // Allowed requests
    await guarded(`https://sqladmin.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}/instances/${ALLOWED_LIVE_INSTANCE}`);
    await guarded(
      `https://cloudresourcemanager.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}:testIamPermissions`,
      { method: 'POST', body: JSON.stringify({ permissions: ['cloudsql.instances.get'] }) },
    );
    await guarded(
      `https://sqladmin.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}/instances/${ALLOWED_LIVE_INSTANCE}/databases`,
      { method: 'POST', body: JSON.stringify({ name: scope.ephemeralDbName, charset: 'UTF8', collation: 'C' }) },
    );
    await guarded(
      `https://sqladmin.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}/instances/${ALLOWED_LIVE_INSTANCE}/databases/${scope.ephemeralDbName}`,
      { method: 'DELETE' },
    );
    await guarded(
      `https://sqladmin.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}/instances/${ALLOWED_LIVE_INSTANCE}/users`,
      { method: 'POST', body: JSON.stringify({ name: scope.ephemeralUserName, password: 'x' }) },
    );
    await guarded(
      `https://sqladmin.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}/instances/${ALLOWED_LIVE_INSTANCE}/users?name=${scope.ephemeralUserName}`,
      { method: 'PUT', body: JSON.stringify({ name: scope.ephemeralUserName, password: 'y' }) },
    );
    await guarded(
      `https://sqladmin.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}/instances/${ALLOWED_LIVE_INSTANCE}/users?name=${scope.ephemeralUserName}`,
      { method: 'DELETE' },
    );
    expect(baseFetch).toHaveBeenCalledTimes(7);
    baseFetch.mockClear();

    // Blocked mutations & scope escapes (MUST throw synchronously before calling baseFetch)
    const blocked: Array<[string, RequestInit?]> = [
      // Wrong project GET
      ['https://sqladmin.googleapis.com/v1/projects/other-project-123456/instances/test-db'],
      // Minting a token for another identity (Soldeck acts as the signed-in account only)
      ['https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/x%40p.iam.gserviceaccount.com:generateAccessToken', { method: 'POST', body: '{}' }],
      // IAM policy write
      [`https://cloudresourcemanager.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}:setIamPolicy`, { method: 'POST', body: '{}' }],
      // Storage write to tfstate bucket
      ['https://storage.googleapis.com/upload/storage/v1/b/example-sandbox-project-tfstate/o?name=hack', { method: 'POST', body: '{}' }],
      // Secret Manager write
      [`https://secretmanager.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}/secrets?secretId=foo`, { method: 'POST', body: '{}' }],
      // Cloud SQL instance patch / restart / delete
      [`https://sqladmin.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}/instances/${ALLOWED_LIVE_INSTANCE}`, { method: 'PATCH', body: '{}' }],
      [`https://sqladmin.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}/instances/${ALLOWED_LIVE_INSTANCE}/restart`, { method: 'POST' }],
      [`https://sqladmin.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}/instances/${ALLOWED_LIVE_INSTANCE}`, { method: 'DELETE' }],
      // Unrelated database name delete/create
      [`https://sqladmin.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}/instances/${ALLOWED_LIVE_INSTANCE}/databases/postgres`, { method: 'DELETE' }],
      [`https://sqladmin.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}/instances/${ALLOWED_LIVE_INSTANCE}/databases`, { method: 'POST', body: JSON.stringify({ name: 'soldeck_smoke_other' }) }],
      // Unrelated user name update/delete
      [`https://sqladmin.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}/instances/${ALLOWED_LIVE_INSTANCE}/users?name=postgres`, { method: 'DELETE' }],
      [`https://sqladmin.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}/instances/${ALLOWED_LIVE_INSTANCE}/users?name=${scope.ephemeralUserName}`, { method: 'PUT', body: JSON.stringify({ name: 'postgres', password: 'x' }) }],
      // Non-HTTPS or external host
      ['http://sqladmin.googleapis.com/v1/projects/example-sandbox-project/instances/test-db'],
      ['https://evil.example.com/exfil', { method: 'POST', body: '{}' }],
    ];

    for (const [url, init] of blocked) {
      expect(() => guarded(url, init), `${init?.method ?? 'GET'} ${url}`).toThrow(/Live smoke guard blocked/);
    }

    // Request objects (which carry their own method/body outside `init`) MUST be rejected outright!
    expect(() =>
      guarded(new Request(`https://sqladmin.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}/instances/${ALLOWED_LIVE_INSTANCE}`, { method: 'DELETE' })),
    ).toThrow(/Live smoke guard blocked/);
    expect(() =>
      guarded(new Request(`https://cloudresourcemanager.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}:setIamPolicy`, { method: 'POST', body: '{}' })),
    ).toThrow(/Live smoke guard blocked/);
    expect(() =>
      guarded(new Request('https://storage.googleapis.com/upload/storage/v1/b/example-sandbox-project-tfstate/o?name=hack', { method: 'POST', body: '{}' })),
    ).toThrow(/Live smoke guard blocked/);

    expect(baseFetch).not.toHaveBeenCalled();
  });

  test('LiveSmokeOperationTracker retains unsettled handles, blocks subsequent mutations, and blocks overlapping cleanup until settled', async () => {
    const tracker = new LiveSmokeOperationTracker();
    const dbCreateOp = { projectId: ALLOWED_LIVE_PROJECT_ID, operationName: 'op-db-create-stuck' };

    tracker.assertNoPending('create database');
    tracker.recordSubmitted(dbCreateOp);
    expect(tracker.hasPending()).toBe(true);

    // Unsettled DB operation blocks subsequent user lifecycle mutations and cleanup deletes (never overwrites pending handle)
    expect(() => tracker.assertNoPending('start user lifecycle mutations')).toThrow('op-db-create-stuck');
    expect(() => tracker.assertNoPending('delete ephemeral smoke database')).toThrow('op-db-create-stuck');

    // Polling timeout retains the unsettled handle instead of clearing it
    const timedOut = await tracker.settlePending(async () => {
      throw new Error('Timed out waiting for operation');
    }, Date.now() + 1000);
    expect(timedOut.settled).toBe(false);
    expect(timedOut.errors[0]).toContain('op-db-create-stuck');
    expect(tracker.hasPending()).toBe(true);
    expect(tracker.pendingHandles()).toEqual([dbCreateOp]);
    expect(() => tracker.assertNoPending('delete ephemeral smoke database')).toThrow('op-db-create-stuck');

    // Once polling succeeds, the handle is cleared and cleanup may proceed safely
    const settled = await tracker.settlePending(async () => {}, Date.now() + 1000);
    expect(settled.settled).toBe(true);
    expect(settled.errors).toEqual([]);
    expect(tracker.hasPending()).toBe(false);
    expect(() => tracker.assertNoPending('delete ephemeral smoke database')).not.toThrow();
  });
});
