/**
 * Opt-in live check of the signed-in account's access (read-only: Cloud Resource Manager search and
 * testIamPermissions only; it changes nothing).
 *
 * Run with vitest.live.config.ts, signed in with Google (Application Default Credentials):
 *   SOLDECK_LIVE_ACCOUNT_SMOKE=true pnpm exec vitest run --config vitest.live.config.ts tests/smoke/live-account-access.smoke.test.ts
 *
 * It proves every permission in the catalog is one Google accepts in testIamPermissions (an
 * unknown permission makes Google reject the whole call), that an Owner of the sandbox holds them
 * all, and that discovery works with the account's own credentials.
 */
import { describe, expect, test } from 'vitest';
import { ALL_CHECKED_PERMISSIONS, TEST_IAM_PERMISSIONS_BATCH } from '../../packages/core/src/index';
import { GcpAccountAccessAdapter } from '../../packages/gcp/src/gcp-account-access';
import { GcpUserTokenProvider } from '../../packages/gcp/src/gcp-token-provider';
import { ALLOWED_LIVE_PROJECT_ID } from './live-database-guard';

/** Only reads leave this process: GETs, the search calls and testIamPermissions. */
const readOnlyFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const method = (init?.method ?? 'GET').toUpperCase();
  const allowed = method === 'GET' || (method === 'POST' && url.hostname === 'cloudresourcemanager.googleapis.com' && url.pathname.endsWith(':testIamPermissions'));
  if (!allowed) throw new Error(`Live account smoke blocked ${method} ${url.hostname}${url.pathname}`);
  return fetch(input, init);
};

describe.skipIf(process.env.SOLDECK_LIVE_ACCOUNT_SMOKE !== 'true')('live account access (read-only)', () => {
  const tokens = new GcpUserTokenProvider({ fetchImpl: readOnlyFetch });
  const adapter = new GcpAccountAccessAdapter({ tokens });

  test('every catalog permission is accepted by testIamPermissions, and the sandbox Owner holds all of them', async () => {
    expect(ALL_CHECKED_PERMISSIONS.length).toBeGreaterThan(0);
    for (let start = 0; start < ALL_CHECKED_PERMISSIONS.length; start += TEST_IAM_PERMISSIONS_BATCH) {
      const permissions = ALL_CHECKED_PERMISSIONS.slice(start, start + TEST_IAM_PERMISSIONS_BATCH);
      // One permission per call too, so an invalid one is named exactly.
      for (const permission of permissions) {
        await expect(tokens.requestJson(null,
          `https://cloudresourcemanager.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}:testIamPermissions`,
          { method: 'POST', body: JSON.stringify({ permissions: [permission] }) }), permission).resolves.toBeDefined();
      }
    }
    const access = await adapter.checkProject(ALLOWED_LIVE_PROJECT_ID);
    expect(access.error).toBeUndefined();
    expect(access.level).toBe('full');
    expect(access.granted).toEqual([...ALL_CHECKED_PERMISSIONS]);
  }, 120_000);

  test('discovery lists the sandbox with the account\'s own credentials', async () => {
    const hierarchy = await adapter.listHierarchy();
    expect(hierarchy.account).toMatch(/@/);
    expect(hierarchy.projects.map(project => project.projectId)).toContain(ALLOWED_LIVE_PROJECT_ID);
  }, 60_000);
});
