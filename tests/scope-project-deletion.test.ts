import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { WaitingForChangeError } from '../packages/core/src/waiting-for-change';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { DELETION_OUT_OF_REACH_BLOCKER, projectDeletionBlockers, projectDeletions } from '../packages/db/src/project-deletion';
import { hiddenEntityIds } from '../packages/db/src/project-reach';
import { createHarness } from './harness';

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 30_000);

async function seedProject(suffix: string) {
  const projectId = `example-pdel-${suffix}-${randomUUID().slice(0, 6)}`;
  return harness.targets.register({ projectId, displayName: `Project ${suffix}`, defaultRegion: 'europe-west1' });
}

describe('projectDeletionBlockers and scoped application deletions', () => {
  test('a running application deletion whose plan only covers another project does not block deleting this project', async () => {
    const projectA = await seedProject('a');
    const projectB = await seedProject('b');
    const store = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const mixedApp = await store.createApplication({ name: `MixedApp-${randomUUID().slice(0, 6)}` });
    await store.createEnvironment(mixedApp.id, { name: 'env-a', cloudTargetId: projectA.id, protectionTier: 'standard' });
    const envB = await store.createEnvironment(mixedApp.id, { name: 'env-b', cloudTargetId: projectB.id, protectionTier: 'standard' });

    const deletionId = randomUUID();
    const plan = {
      environments: [{
        id: envB.id,
        name: envB.name,
        cloudTargetId: projectB.id,
        projectId: projectB.projectId,
        projectName: projectB.displayName,
        protectionTier: 'standard',
        disconnected: false,
        state: 'waiting',
        reason: null,
        hasCloudResources: false,
        recordsRemoved: false,
        attempt: 1,
        teardownId: null,
        items: [],
        databases: [],
        buckets: [],
      }],
      outOfScopeCloudTargetIds: [projectA.id],
    };
    await harness.pool.query(
      `INSERT INTO application_deletions
         (id, organization_id, application_id, application_name, status, requested_by, scope_digest, plan)
       VALUES ($1, $2, $3, $4, 'running', 'other@example.com', 'digest-b', $5::jsonb)`,
      [deletionId, DEFAULT_ORGANIZATION_ID, mixedApp.id, mixedApp.name, JSON.stringify(plan)],
    );

    // Project A is not in the deletion plan, so it must not be blocked.
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, projectA.id)).toEqual([]);

    // Project B IS in the deletion plan, so it must still be blocked.
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, projectB.id)).toEqual([
      expect.objectContaining({
        kind: 'work',
        message: expect.stringContaining('1 change in this project is still running or waiting'),
      }),
    ]);

    // Even after envB's row is removed while the run is incomplete (still unfinished in plan), Project B remains blocked.
    await harness.pool.query('DELETE FROM environments WHERE id = $1', [envB.id]);
    await harness.pool.query(`UPDATE application_deletions SET status = 'incomplete' WHERE id = $1`, [deletionId]);
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, projectB.id)).toHaveLength(1);
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, projectA.id)).toEqual([]);
  });

  test('an incomplete grouping deletion whose part in project B is already finished does not block deleting B', async () => {
    const projectB = await seedProject('f6b');
    const projectC = await seedProject('f6c');
    const store = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const app = await store.createApplication({ name: `F6App-${randomUUID().slice(0, 6)}` });
    const envB = await store.createEnvironment(app.id, { name: 'env-b', cloudTargetId: projectB.id, protectionTier: 'standard' });
    const envC = await store.createEnvironment(app.id, { name: 'env-c', cloudTargetId: projectC.id, protectionTier: 'standard' });

    const deletionId = randomUUID();
    const plan = {
      environments: [
        {
          id: envB.id, name: envB.name, cloudTargetId: projectB.id, projectId: projectB.projectId, projectName: projectB.displayName,
          protectionTier: 'standard', disconnected: false, state: 'deleted', reason: null, hasCloudResources: false,
          recordsRemoved: true, attempt: 1, teardownId: null, items: [], databases: [], buckets: [],
        },
        {
          id: envC.id, name: envC.name, cloudTargetId: projectC.id, projectId: projectC.projectId, projectName: projectC.displayName,
          protectionTier: 'standard', disconnected: false, state: 'failed', reason: 'Google refused.', hasCloudResources: false,
          recordsRemoved: false, attempt: 1, teardownId: null, items: [], databases: [], buckets: [],
        },
      ],
    };
    await harness.pool.query(
      `INSERT INTO application_deletions
         (id, organization_id, application_id, application_name, status, requested_by, scope_digest, plan)
       VALUES ($1, $2, $3, $4, 'incomplete', 'other@example.com', $5, $6::jsonb)`,
      [deletionId, DEFAULT_ORGANIZATION_ID, app.id, app.name, `digest-${deletionId.slice(0, 6)}`, JSON.stringify(plan)],
    );
    await harness.pool.query('DELETE FROM environments WHERE id = $1', [envB.id]);

    // Project B's part is finished (deleted + recordsRemoved): it is no longer blocked.
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, projectB.id)).toEqual([]);
    // Project C's part failed and is not finished: it remains blocked.
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, projectC.id)).toHaveLength(1);
    // And the run remains hidden from an account that cannot reach C.
    expect(await hiddenEntityIds(harness.pool, DEFAULT_ORGANIZATION_ID, [deletionId], [projectC.id])).toEqual([deletionId]);
  });

  test('a running grouping deletion with no environments list in its plan falls back to the grouping\'s Environments, and uppercase plan ids match', async () => {
    const projectB = await seedProject('f7b');
    const projectU = await seedProject('f7u');
    const store = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const appNoList = await store.createApplication({ name: `F7NoList-${randomUUID().slice(0, 6)}` });
    await store.createEnvironment(appNoList.id, { name: 'env-n', cloudTargetId: projectB.id, protectionTier: 'standard' });
    const noListId = randomUUID();
    await harness.pool.query(
      `INSERT INTO application_deletions
         (id, organization_id, application_id, application_name, status, requested_by, scope_digest, plan)
       VALUES ($1, $2, $3, $4, 'running', 'other@example.com', $5, '{}'::jsonb)`,
      [noListId, DEFAULT_ORGANIZATION_ID, appNoList.id, appNoList.name, `digest-${noListId.slice(0, 6)}`],
    );
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, projectB.id)).toHaveLength(1);
    expect(await hiddenEntityIds(harness.pool, DEFAULT_ORGANIZATION_ID, [noListId], [projectB.id])).toEqual([noListId]);

    // Uppercase UUID in the plan still matches both blockers and hiddenEntityIds.
    const appUpper = await store.createApplication({ name: `F7Upper-${randomUUID().slice(0, 6)}` });
    const envU = await store.createEnvironment(appUpper.id, { name: 'env-u', cloudTargetId: projectU.id, protectionTier: 'standard' });
    const upperId = randomUUID();
    await harness.pool.query(
      `INSERT INTO application_deletions
         (id, organization_id, application_id, application_name, status, requested_by, scope_digest, plan)
       VALUES ($1, $2, $3, $4, 'running', 'other@example.com', $5, $6::jsonb)`,
      [upperId, DEFAULT_ORGANIZATION_ID, appUpper.id, appUpper.name, `digest-${upperId.slice(0, 6)}`, JSON.stringify({
        environments: [{
          id: envU.id, name: envU.name, cloudTargetId: projectU.id.toUpperCase(), projectId: projectU.projectId,
          projectName: projectU.displayName, protectionTier: 'standard', disconnected: false, state: 'waiting',
          reason: null, hasCloudResources: false, recordsRemoved: false, attempt: 1, teardownId: null,
          items: [], databases: [], buckets: [],
        }],
      })],
    );
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, projectU.id)).toHaveLength(1);
    expect(await hiddenEntityIds(harness.pool, DEFAULT_ORGANIZATION_ID, [upperId], [projectU.id])).toEqual([upperId]);
  });

  /** A grouping with one Environment in each given project, and an unfinished deletion of it with this stored plan. */
  async function unfinishedDeletion(projects: Array<{ id: string }>, plan: (environments: Array<{ id: string; name: string; cloudTargetId: string }>) => unknown) {
    const store = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const app = await store.createApplication({ name: `Plan-${randomUUID().slice(0, 8)}` });
    const environments = [];
    for (const [index, project] of projects.entries()) {
      const environment = await store.createEnvironment(app.id, { name: `env-${index}`, cloudTargetId: project.id, protectionTier: 'standard' });
      environments.push({ id: environment.id, name: environment.name, cloudTargetId: project.id });
    }
    const id = randomUUID();
    await harness.pool.query(
      `INSERT INTO application_deletions
         (id, organization_id, application_id, application_name, status, requested_by, scope_digest, plan)
       VALUES ($1, $2, $3, $4, 'running', 'other@example.com', $5, $6::jsonb)`,
      [id, DEFAULT_ORGANIZATION_ID, app.id, app.name, `digest-${id.slice(0, 8)}`, JSON.stringify(plan(environments))],
    );
    return { id, name: app.name, environments };
  }

  test.each([
    ['an empty list', () => ({ environments: [] })],
    ['a list that is not a list', () => ({ environments: 'none' })],
    ['a list with no entry that names a project', () => ({ environments: [null, 'text', 7, { name: 'env-0' }, { cloudTargetId: 'not-an-id' }, { cloudTargetId: 12 }] })],
  ])('a deletion whose stored plan has %s covers the projects of the grouping\'s Environments', async (_label, plan) => {
    const project = await seedProject('fb');
    const other = await seedProject('fbo');
    const deletion = await unfinishedDeletion([project], plan);
    // It blocks deleting the project, and an account that cannot reach the project is shown nothing of it.
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, project.id)).toHaveLength(1);
    expect(await hiddenEntityIds(harness.pool, DEFAULT_ORGANIZATION_ID, [deletion.id], [project.id])).toEqual([deletion.id]);
    // A project the grouping has nothing in is neither blocked nor a reason to hide it.
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, other.id)).toEqual([]);
    expect(await hiddenEntityIds(harness.pool, DEFAULT_ORGANIZATION_ID, [deletion.id], [other.id])).toEqual([]);
  });

  test.each([
    ['a text', 'true'], ['a number', 1], ['nothing', null], ['a list', [true]], ['false', false],
  ])('a plan entry whose "records removed" mark is %s is not finished: it blocks, and reading it does not fail', async (_label, recordsRemoved) => {
    const project = await seedProject('mark');
    await unfinishedDeletion([project], environments => ({
      environments: environments.map(environment => ({ ...environment, state: 'deleted', recordsRemoved })),
    }));
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, project.id)).toHaveLength(1);
  });

  test('an entry without the mark blocks, an entry marked removed does not', async () => {
    const pending = await seedProject('mm');
    const done = await seedProject('md');
    await unfinishedDeletion([pending, done], environments => ({
      environments: [
        { ...environments[0], state: 'deleted' },
        { ...environments[1], state: 'waiting', recordsRemoved: true },
      ],
    }));
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, pending.id)).toHaveLength(1);
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, done.id)).toEqual([]);
  });

  test('a project blocked by a deletion the account cannot be shown gets a message it can act on, which names nothing hidden', async () => {
    const visible = await seedProject('rv');
    const hidden = await seedProject('rh');
    const deletion = await unfinishedDeletion([visible, hidden], environments => ({
      environments: environments.map(environment => ({ ...environment, state: 'waiting', recordsRemoved: false })),
    }));

    // An account that reaches both is told how many changes, and where to cancel them.
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, visible.id)).toEqual([
      expect.objectContaining({ kind: 'work', message: expect.stringContaining('1 change in this project is still running or waiting'), linkLabel: 'Open Activity' }),
    ]);

    // An account that cannot reach the other project is not sent to Activity, where it would find nothing.
    const blockers = await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, visible.id, [hidden.id]);
    expect(blockers).toEqual([DELETION_OUT_OF_REACH_BLOCKER]);
    const shown = JSON.stringify(blockers);
    expect(shown).not.toMatch(/Activity/);
    expect(shown).toContain('Sign in with a Google account that reaches every project of that deletion');
    for (const secret of [deletion.id, deletion.name, hidden.id, hidden.projectId, hidden.displayName, ...deletion.environments.flatMap(e => [e.id, e.name])]) {
      expect(shown).not.toContain(secret);
    }
    // The preview and the refusal carry the same message.
    const service = projectDeletions(harness.pool, harness.boss, {
      organizationId: DEFAULT_ORGANIZATION_ID, actor: 'restricted@example.com', hiddenCloudTargetIds: [hidden.id],
    }, {
      lifecycle: {
        readProject: async () => ({ state: 'ACTIVE', deleteTime: null }),
        deleteProject: async () => { throw new Error('must not be called'); },
        restoreProject: async () => {},
        canRestore: async () => true,
      },
    });
    expect((await service.preview(visible.id)).blockers).toEqual([DELETION_OUT_OF_REACH_BLOCKER]);
    await expect(service.deleteFromGoogle(visible.id, visible.projectId)).rejects.toMatchObject({ blockers: [DELETION_OUT_OF_REACH_BLOCKER] });

    // A deletion the account can see fully, in the same project, is still counted and linked.
    await unfinishedDeletion([visible], environments => ({
      environments: environments.map(environment => ({ ...environment, state: 'waiting', recordsRemoved: false })),
    }));
    const both = await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, visible.id, [hidden.id]);
    expect(both).toEqual([
      expect.objectContaining({ message: expect.stringContaining('1 change in this project is still running or waiting') }),
      DELETION_OUT_OF_REACH_BLOCKER,
    ]);
  });

  test('the store itself refuses a project the account cannot reach: its preview, its deletion, and its record once deleted', async () => {
    const hidden = await seedProject('sh');
    let askedGoogle = false;
    const lifecycle = {
      readProject: async () => ({ state: 'ACTIVE' as const, deleteTime: null }),
      deleteProject: async () => { askedGoogle = true; },
      restoreProject: async () => {},
      canRestore: async () => true,
    };
    const restricted = projectDeletions(harness.pool, harness.boss, {
      organizationId: DEFAULT_ORGANIZATION_ID, actor: 'restricted@example.com', hiddenCloudTargetIds: [hidden.id],
    }, { lifecycle });
    const reaching = projectDeletions(harness.pool, harness.boss, {
      organizationId: DEFAULT_ORGANIZATION_ID, actor: 'reaching@example.com',
    }, { lifecycle });

    await expect(restricted.preview(hidden.id)).rejects.toMatchObject({ message: 'Project not found.' });
    await expect(restricted.deleteFromGoogle(hidden.id, hidden.projectId)).rejects.toThrow();
    expect(askedGoogle).toBe(false);
    // The same project is there for an account that reaches it, so the refusal is about reach.
    expect((await reaching.preview(hidden.id)).blockers).toEqual([]);

    await reaching.deleteFromGoogle(hidden.id, hidden.projectId);
    expect(askedGoogle).toBe(true);
    expect(await restricted.findDeleted(hidden.id)).toBeNull();
    expect(await reaching.findDeleted(hidden.id)).not.toBeNull();

    // Nor does it note that Google has purged it, or take it off the list: for this account there is no such project.
    await restricted.notePurged(hidden.id);
    expect((await reaching.findDeleted(hidden.id))!.purgedAt).toBeNull();
    await expect(restricted.removeFromList(hidden.id, 'NOT_VISIBLE')).rejects.toMatchObject({ message: 'Project not found.' });
    expect(await reaching.findDeleted(hidden.id)).not.toBeNull();
    await reaching.notePurged(hidden.id);
    expect((await reaching.findDeleted(hidden.id))!.purgedAt).not.toBeNull();
  });

  test('projectDeletions change queue hides a blocking multi-project deletion that touches a hidden project', async () => {
    const projectVisible = await seedProject('qvis');
    const projectHidden = await seedProject('qhid');
    const store = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const app = await store.createApplication({ name: `QueueApp-${randomUUID().slice(0, 6)}` });
    const envVis = await store.createEnvironment(app.id, { name: 'env-vis', cloudTargetId: projectVisible.id, protectionTier: 'standard' });
    const envHid = await store.createEnvironment(app.id, { name: 'env-hid', cloudTargetId: projectHidden.id, protectionTier: 'standard' });
    const deletionId = randomUUID();
    await harness.pool.query(
      `INSERT INTO application_deletions
         (id, organization_id, application_id, application_name, status, requested_by, scope_digest, plan)
       VALUES ($1, $2, $3, $4, 'running', 'other@example.com', $5, $6::jsonb)`,
      [deletionId, DEFAULT_ORGANIZATION_ID, app.id, app.name, `digest-${deletionId.slice(0, 6)}`, JSON.stringify({
        environments: [
          { id: envVis.id, name: envVis.name, cloudTargetId: projectVisible.id, projectId: projectVisible.projectId, state: 'waiting', recordsRemoved: false },
          { id: envHid.id, name: envHid.name, cloudTargetId: projectHidden.id, projectId: projectHidden.projectId, state: 'waiting', recordsRemoved: false },
        ],
      })],
    );

    const holder = await harness.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM cloud_targets WHERE id = $1 FOR UPDATE', [projectVisible.id]);
      const service = projectDeletions(harness.pool, harness.boss, {
        organizationId: DEFAULT_ORGANIZATION_ID,
        actor: 'restricted@example.com',
        hiddenCloudTargetIds: [projectHidden.id],
      }, {
        lifecycle: {
          readProject: async () => ({ state: 'ACTIVE', deleteTime: null }),
          deleteProject: async () => {},
          restoreProject: async () => {},
          canRestore: async () => true,
        },
      });
      const err = await service.deleteFromGoogle(projectVisible.id, projectVisible.projectId).then(() => null, e => e);
      expect(err).toBeInstanceOf(WaitingForChangeError);
      expect((err as WaitingForChangeError).running).toBeNull();
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      holder.release();
    }
  });
});
