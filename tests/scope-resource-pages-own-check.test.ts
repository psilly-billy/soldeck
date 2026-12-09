/**
 * The bucket page's and the job page's own check.
 *
 * The request check refuses an address that names a bucket or a job out of reach, and the stores
 * refuse to read one. Each page checks a third time, on what its store handed back, so that
 * neither of the two has to be right for the page to stay empty. Here the stores are replaced by
 * ones that hand back whatever they are asked for, and the page is asked for its title: the one
 * thing it says about a bucket or job before anything else is rendered.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';

const fake = vi.hoisted(() => ({
  actor: null as unknown,
  detail: null as null | ((origin: string, id: string) => Promise<unknown>),
}));
vi.mock('../apps/web/src/runtime', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  getBucketsRuntime: async () => ({ detail: (origin: string, id: string) => fake.detail!(origin, id) }),
  getJobsRuntime: async () => ({ detail: (origin: string, id: string) => fake.detail!(origin, id) }),
}));
vi.mock('../apps/web/src/server-auth', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  resolvePageAuth: async () => ({ status: 'authenticated', actor: fake.actor }),
}));

const PLAIN = { title: { absolute: 'Soldeck' } };

describe.each([
  ['bucket', '../apps/web/src/app/buckets/[origin]/[id]/page', 'bucketName'],
  ['job', '../apps/web/src/app/jobs/[origin]/[id]/page', 'jobName'],
] as const)('the %s page', (kind, file, nameField) => {
  test('says nothing of one whose project the account cannot reach, whatever the store answered', async () => {
    const page = await import(/* @vite-ignore */ file) as { generateMetadata(props: { params: Promise<{ origin: string; id: string }> }): Promise<unknown> };
    const target = randomUUID();
    const account: ActorContext = { organizationId: randomUUID(), actor: 'someone@example.com' };
    fake.detail = async () => ({
      [nameField]: `out-of-reach-${kind}`, environment: { name: 'production' }, target: { id: target, projectId: 'example-out-of-reach-0001' },
    });
    // A new id each time: what a page loaded for one account is kept for that account.
    const title = async (actor: ActorContext) => {
      fake.actor = actor;
      return page.generateMetadata({ params: Promise.resolve({ origin: 'managed', id: randomUUID() }) });
    };

    expect(await title({ ...account, hiddenCloudTargetIds: [target] })).toEqual(PLAIN);
    expect(await title({ ...account, hiddenCloudTargetIds: [randomUUID(), target] })).toEqual(PLAIN);
    // The same answer of the store is shown to an account that reaches the project.
    const shown = `out-of-reach-${kind}`;
    expect(JSON.stringify(await title(account))).toContain(shown);
    expect(JSON.stringify(await title({ ...account, hiddenCloudTargetIds: [randomUUID()] }))).toContain(shown);
  }, 120_000);
});
