/**
 * The project workspace's own check (apps/web/src/app/projects/workspace-page.tsx).
 *
 * The request check refuses an address that names an Environment out of reach, and the
 * applications store refuses to read one. The workspace loader checks a third time, on what the
 * store handed back, so that neither of the two has to be right for the page to stay empty. Here
 * the store is replaced by one that hands back whatever it is asked for.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import { EnvironmentNotFound } from '../packages/core/src/applications';

const store = vi.hoisted(() => ({ overview: null as null | ((id: string) => Promise<unknown>) }));
vi.mock('../apps/web/src/runtime', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  getApplicationsRuntime: async () => ({ getEnvironmentOverview: (id: string) => store.overview!(id) }),
}));

describe('the workspace loader', () => {
  test('does not hand on an Environment whose project the account cannot reach, whatever the store answered', async () => {
    const { findEnvironment } = await import('../apps/web/src/app/projects/workspace-page');
    const target = randomUUID();
    const environment = { id: randomUUID(), name: 'production', cloudTargetId: target };
    const cloudTarget = { id: target, projectId: 'example-out-of-reach-0001', displayName: 'Out of reach' };
    store.overview = async () => ({ environment, cloudTarget });
    const account = { organizationId: randomUUID(), actor: 'someone@example.com' };

    expect(await findEnvironment({ ...account, hiddenCloudTargetIds: [target] }, environment.id)).toBeNull();
    expect(await findEnvironment({ ...account, hiddenCloudTargetIds: [randomUUID(), target] }, environment.id)).toBeNull();
    // The same answer of the store is handed on to an account that reaches the project.
    expect(await findEnvironment(account, environment.id)).toEqual({ environment, cloudTarget });
    expect(await findEnvironment({ ...account, hiddenCloudTargetIds: [randomUUID()] }, environment.id)).toEqual({ environment, cloudTarget });

    // And "no such Environment" from the store reads the same as "out of reach".
    store.overview = async () => { throw new EnvironmentNotFound('Environment not found.'); };
    expect(await findEnvironment(account, randomUUID())).toBeNull();
  }, 60_000);
});
