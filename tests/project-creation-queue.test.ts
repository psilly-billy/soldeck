/**
 * "Create project" end to end through the real queue: the request records the creation and answers
 * at once, the worker (`runProjectCreationWorker` on pg-boss) carries it, and the page, reloaded at
 * any time, follows the record. A worker that starts after the request, even with the queued job
 * lost, picks the creation up from the record.
 */
import { afterAll, beforeAll, expect, test } from 'vitest';
import { cloudTargets, DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import { FakeProjectCreationAdapter } from '../packages/core/src/fakes/project-creation';
import { FakeProjectLifecycleAdapter } from '../packages/core/src/fakes/project-deletion';
import { runProjectCreationWorker, WAITING_FOR_WORKER } from '../packages/db/src/project-creation';
import {
  projectCreationRoutes, resetProjectCreations, type ProjectCreationDependencies, type ProjectCreationRun,
} from '../apps/web/src/project-creation-api';
import { createHarness } from './harness';

const ACCOUNT = 'you@example.com';
const BASE = 'http://127.0.0.1:3999';

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); resetProjectCreations(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 30_000);

const post = (projectId: string) => new Request(`${BASE}/api/account/project-creation`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ displayName: 'Example project', projectId, parent: null, billingAccount: null, defaultRegion: 'europe-west1' }),
});
/** What a reloaded page asks: the account's current or latest creation. */
const reload = () => new Request(`${BASE}/api/account/project-creation`);

async function until(routes: ReturnType<typeof projectCreationRoutes>, done: (run: ProjectCreationRun) => boolean): Promise<ProjectCreationRun> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const { creation } = await (await routes.GET(reload())).json() as { creation: ProjectCreationRun };
    if (creation && done(creation)) return creation;
    if (Date.now() > deadline) throw new Error(`The creation did not finish: ${JSON.stringify(creation)}`);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

test('the request answers at once, the worker creates the project, and a reload follows it to the end', async () => {
  const webGoogle = new FakeProjectCreationAdapter();
  const workerGoogle = new FakeProjectCreationAdapter();
  const accounts = new FakeAccountAccessAdapter();
  const deps: ProjectCreationDependencies = {
    pool: harness.pool, boss: harness.boss, accounts, creator: webGoogle, targets: async () => harness.targets,
  };
  const routes = projectCreationRoutes(async () => deps);

  // No worker yet: the creation is recorded and waits for it, and says so.
  const first = await routes.POST(post('queued-before-worker'));
  expect(first.status).toBe(202);
  const queued = (await (await routes.GET(reload())).json() as { creation: ProjectCreationRun }).creation;
  expect(queued).toMatchObject({ projectId: 'queued-before-worker', status: 'running', step: 'queued', waiting: WAITING_FOR_WORKER });
  // The web request asked Google nothing.
  expect(webGoogle.created).toEqual([]);
  // The queued job is lost (for example, its retention ran out while the worker was off).
  await harness.pool.query(`DELETE FROM pgboss.job WHERE name = 'project-creation'`);

  const lifecycle = new FakeProjectLifecycleAdapter();
  await runProjectCreationWorker(harness.boss, {
    pool: harness.pool, creator: workerGoogle, accounts,
    targets: async actor => {
      const service = cloudTargets(harness.pool, harness.boss, actor);
      return { register: input => service.register(input, { reach: { probe: lifecycle, account: ACCOUNT } }), verify: id => service.verify(id) };
    },
    signedInAccount: async () => ACCOUNT,
    sleep: async () => {}, accessAttempts: 1,
  });

  // The worker picked the creation up from the record.
  const done = await until(routes, run => run.status !== 'running');
  expect(done).toMatchObject({ projectId: 'queued-before-worker', status: 'succeeded', project: 'created', waiting: null });
  expect(done.cloudTargetId).toBeTruthy();

  // A creation requested while the worker runs is carried from the queue.
  expect((await routes.POST(post('queued-with-worker'))).status).toBe(202);
  const second = await until(routes, run => run.projectId === 'queued-with-worker' && run.status !== 'running');
  expect(second).toMatchObject({ status: 'succeeded', project: 'created' });

  expect(workerGoogle.created.map(project => project.projectId)).toEqual(['queued-before-worker', 'queued-with-worker']);
  const { rows } = await harness.pool.query(`SELECT project_id FROM cloud_targets WHERE organization_id = $1 AND project_id LIKE 'queued-%'`,
    [DEFAULT_ORGANIZATION_ID]);
  expect(rows).toHaveLength(2);
}, 40_000);

test('one job per creation: a waiting creation puts its job back, and a restarted worker adds none', async () => {
  // Runs after the test above, whose worker is still registered: it is stopped first.
  await harness.boss.offWork('project-creation');
  const web = new FakeProjectCreationAdapter();
  const deps: ProjectCreationDependencies = {
    pool: harness.pool, boss: harness.boss, accounts: new FakeAccountAccessAdapter(), creator: web, targets: async () => harness.targets,
  };
  const routes = projectCreationRoutes(async () => deps);
  expect((await routes.POST(post('waits-for-account'))).status).toBe(202);
  const { rows: [creation] } = await harness.pool.query<{ id: string }>(`SELECT id FROM project_creations WHERE project_id = 'waits-for-account'`);
  const jobsOf = async () => (await harness.pool.query<{ id: string; state: string }>(
    `SELECT id, state FROM pgboss.job WHERE name = 'project-creation' AND data->>'creationId' = $1`, [creation!.id])).rows;
  const [queued] = await jobsOf();

  // Another account is signed in: the creation waits. Each step puts the same job back.
  let steps = 0;
  const work = {
    pool: harness.pool, creator: new FakeProjectCreationAdapter(), accounts: new FakeAccountAccessAdapter(),
    targets: async () => ({ register: async () => { throw new Error('not reached'); }, verify: async () => {} }),
    signedInAccount: async () => { steps++; return 'someone-else@example.com'; },
  };
  await runProjectCreationWorker(harness.boss, work);
  const deadline = Date.now() + 10_000;
  while (steps < 1 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
  expect(steps).toBeGreaterThanOrEqual(1);
  await new Promise(resolve => setTimeout(resolve, 300));
  // A restart (the worker registered again) adds no job: the creation has one.
  await runProjectCreationWorker(harness.boss, work);
  const jobs = await jobsOf();
  expect(jobs.map(job => job.id)).toEqual([queued!.id]);
  expect(['created', 'active']).toContain(jobs[0]!.state);
  await harness.boss.offWork('project-creation');

  // A creation whose job is gone gets exactly one at the next start.
  await harness.pool.query(`DELETE FROM pgboss.job WHERE name = 'project-creation'`);
  await runProjectCreationWorker(harness.boss, { ...work, signedInAccount: async () => null });
  await runProjectCreationWorker(harness.boss, { ...work, signedInAccount: async () => null });
  expect(await jobsOf()).toHaveLength(1);
  await harness.boss.offWork('project-creation');
}, 30_000);
