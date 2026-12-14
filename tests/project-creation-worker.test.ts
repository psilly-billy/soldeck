/**
 * "Create project" is carried by the worker from a record in the database
 * (packages/db/src/project-creation.ts). These tests run the worker's step on a real database with
 * the fake cloud, and stop it at every point between two steps the way a closed terminal or a
 * crash would: the step's hold on the record stays until it expires, and nothing else is saved.
 * The creation then resumes and finishes once: one project, one Cloud Target, one Activity entry.
 */
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { cloudTargets, DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import type { ActorContext } from '../packages/core/src/actor';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import { FakeProjectLifecycleAdapter } from '../packages/core/src/fakes/project-deletion';
import {
  PROJECT_ID_OWNED_MESSAGE, PROJECT_ID_TAKEN_MESSAGE, ProjectCreationRefused, type ProjectCreationPort,
} from '../packages/core/src/project-creation';
import { FakeProjectCreationAdapter } from '../packages/core/src/fakes/project-creation';
import { SignInRequiredError } from '../packages/gcp/src/gcp-user-credentials';
import {
  advanceProjectCreation, BILLING_NOT_LINKED_BY_SOLDECK, CANCELLED_MESSAGE, cancelProjectCreation, GOOGLE_UNREACHABLE_MESSAGE,
  ID_IN_USE_UNKNOWN_MESSAGE, NOT_ADDED_NOTE, NOT_FINISHED_NOTE, NOT_STARTED_IN_TIME_MESSAGE, NOT_STARTED_MESSAGE,
  PROJECT_BEING_DELETED_NOTE, ProjectCreationNotCancellable, readProjectCreation, requestProjectCreation, stepProjectCreation,
  UNKNOWN_OUTCOME_MESSAGE, WAITING_FOR_GOOGLE, WAITING_FOR_GOOGLE_READ, WAITING_FOR_ID_CHECK, WAITING_FOR_NEW_PROJECT,
  WAITING_FOR_WORKER, type ProjectCreationRun, type ProjectCreationWorkDependencies,
} from '../packages/db/src/project-creation';
import { createHarness } from './harness';

// The web app's runtime, for the Activity test: only its database.
const runtime = vi.hoisted(() => ({ pool: null as Pool | null }));
vi.mock('../apps/web/src/runtime', () => ({ getRuntime: async () => ({ pool: runtime.pool }) }));

const ACCOUNT = 'you@example.com';
const OTHER_ACCOUNT = 'someone-else@example.com';
const BILLING = 'billingAccounts/012345-6789AB-CDEF01';
const ORG = DEFAULT_ORGANIZATION_ID;

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 30_000);
beforeEach(async () => { await harness.pool.query('DELETE FROM project_creations'); });

let serial = 0;
const freshId = (prefix = 'created') => `${prefix}-${String(++serial).padStart(6, '0')}`;

/** Thrown at a chosen point: the worker process ends there. */
class Killed extends Error {}

type KillPoint =
  | 'before-create' | 'after-create' | 'during-wait' | 'after-wait'
  | 'before-billing' | 'after-billing' | 'before-register' | 'after-register';

interface World {
  google: FakeProjectCreationAdapter;
  lifecycle: FakeProjectLifecycleAdapter;
  accounts: FakeAccountAccessAdapter;
  deps: ProjectCreationWorkDependencies;
  signedIn: { account: string | null };
  /** Calls the fake Google received, by kind. */
  asked: string[];
  killAt: Set<KillPoint>;
  now: { value: number };
}

function world(options: { killAt?: KillPoint[]; creator?: (google: FakeProjectCreationAdapter, kill: (point: KillPoint) => void) => ProjectCreationPort } = {}): World {
  const google = new FakeProjectCreationAdapter();
  const lifecycle = new FakeProjectLifecycleAdapter();
  const accounts = new FakeAccountAccessAdapter();
  const killAt = new Set(options.killAt ?? []);
  const asked: string[] = [];
  const signedIn = { account: ACCOUNT as string | null };
  const now = { value: Date.now() };
  const kill = (point: KillPoint) => {
    if (killAt.delete(point)) throw new Killed(point);
  };
  const creator: ProjectCreationPort = options.creator?.(google, kill) ?? {
    canCreateProjectsIn: parents => google.canCreateProjectsIn(parents),
    listBillingAccounts: () => google.listBillingAccounts(),
    accountHasProject: () => google.accountHasProject(),
    async requestProject(input) {
      kill('before-create');
      asked.push('create');
      const operation = await google.requestProject(input);
      kill('after-create');
      return operation;
    },
    async waitForProject() {
      asked.push('wait');
      kill('during-wait');
      await google.waitForProject();
      kill('after-wait');
    },
    async linkBillingAccount(projectId, billingAccount) {
      kill('before-billing');
      asked.push('billing');
      await google.linkBillingAccount(projectId, billingAccount);
      kill('after-billing');
    },
    async findCreatedProject(projectId, marker) {
      asked.push('find');
      return google.findCreatedProject(projectId, marker);
    },
  };
  const deps: ProjectCreationWorkDependencies = {
    pool: harness.pool,
    creator,
    accounts,
    // As the worker wires it: Google is asked first whether it shows the project.
    targets: async (actor: ActorContext) => {
      const service = cloudTargets(harness.pool, harness.boss, actor);
      return {
        async register(input) {
          kill('before-register');
          const target = await service.register(input, { reach: { probe: lifecycle, account: actor.googleEmail ?? actor.actor } });
          kill('after-register');
          return target;
        },
        verify: id => service.verify(id),
      };
    },
    signedInAccount: async () => signedIn.account,
    now: () => now.value,
    sleep: async () => {},
    accessAttempts: 1,
    accessRetryDelayMs: 0,
  };
  return { google, lifecycle, accounts, deps, signedIn, asked, killAt, now };
}

async function request(projectId: string, overrides: { billingAccount?: string | null; account?: string } = {}) {
  const billingAccount = overrides.billingAccount === undefined ? BILLING : overrides.billingAccount;
  const { run } = await requestProjectCreation(harness.pool, harness.boss, { organizationId: ORG, account: overrides.account ?? ACCOUNT }, {
    displayName: 'Example project', projectId, parent: null, billingAccount, defaultRegion: 'europe-west1',
    parentName: 'No organisation', billingAccountName: billingAccount ? 'My billing account' : null,
  });
  return run;
}

/** The step's hold on the record runs out, as it does a few minutes after the worker died. */
async function holdExpires(id: string) {
  await harness.pool.query(`UPDATE project_creations SET worker_lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [id]);
}

/** Runs steps until the creation ends; a step that dies is resumed once its hold expired. */
async function runToEnd(w: World, id: string) {
  for (let round = 0; round < 30; round++) {
    let result;
    try {
      result = await advanceProjectCreation(w.deps, ORG, id);
    } catch (error) {
      if (!(error instanceof Killed)) throw error;
      await holdExpires(id);
      continue;
    }
    if (result.outcome === 'settled') return;
    if (result.outcome === 'busy') await holdExpires(id);
  }
  throw new Error('The creation did not end.');
}

async function read(id: string): Promise<ProjectCreationRun> {
  return (await readProjectCreation(harness.pool, { organizationId: ORG, account: ACCOUNT }, { id }))!;
}

async function auditFor(projectId: string, action: string) {
  const { rows } = await harness.pool.query<{ outcome: string; details: Record<string, unknown>; cloud_target_id: string | null }>(
    `SELECT outcome, details, cloud_target_id FROM audit_log WHERE action = $1 AND details->>'projectId' = $2`, [action, projectId]);
  return rows;
}

async function targetsFor(projectId: string) {
  const { rows } = await harness.pool.query<{ id: string }>(
    'SELECT id FROM cloud_targets WHERE organization_id = $1 AND project_id = $2', [ORG, projectId]);
  return rows;
}

describe('a worker that stops between any two steps', () => {
  const points: KillPoint[] = [
    'before-create', 'after-create', 'during-wait', 'after-wait', 'before-billing', 'after-billing', 'before-register', 'after-register',
  ];
  for (const point of points) {
    test(`stopped ${point}: resumes and finishes once`, async () => {
      const projectId = freshId(point);
      const w = world({ killAt: [point] });
      const run = await request(projectId);

      await expect(advanceProjectCreation(w.deps, ORG, run.id)).rejects.toBeInstanceOf(Killed);
      // While the dead step's hold lasts, another step leaves the creation alone.
      expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'busy', again: 15 });
      // A reload meanwhile shows the true state: Soldeck may have asked Google, or knows the project exists.
      const meanwhile = await read(run.id);
      expect(meanwhile.status).toBe('running');
      const known = ['before-billing', 'after-billing', 'before-register', 'after-register'].includes(point);
      expect(meanwhile.project).toBe(known ? 'created' : 'unknown');

      await holdExpires(run.id);
      await runToEnd(w, run.id);

      const done = await read(run.id);
      expect(done).toMatchObject({ status: 'succeeded', project: 'created', billing: 'linked', error: null, note: null, waiting: null });
      // One project in Google Cloud, carrying this creation's label.
      expect(w.google.created).toEqual([{
        projectId, displayName: 'Example project', parent: null, labels: { 'soldeck-creation': run.id },
      }]);
      // Billing linked to this project only (linking again what is linked changes nothing).
      expect(new Set(w.google.linked.map(entry => `${entry.projectId} ${entry.billingAccount}`))).toEqual(new Set([`${projectId} ${BILLING}`]));
      expect(w.google.linked.length).toBe(point === 'after-billing' ? 2 : 1);
      // One Cloud Target, registered once, and one "Create project" entry.
      const targets = await targetsFor(projectId);
      expect(targets).toHaveLength(1);
      expect(done.cloudTargetId).toBe(targets[0]!.id);
      expect(await auditFor(projectId, 'registered')).toHaveLength(1);
      const created = await auditFor(projectId, 'project_created');
      expect(created.map(entry => [entry.outcome, entry.cloud_target_id])).toEqual([['succeeded', targets[0]!.id]]);
      // A worker that stopped right after Google accepted the request looked for the project instead of asking twice.
      expect(w.asked.filter(kind => kind === 'create')).toHaveLength(1);
      if (point === 'after-create') expect(w.asked).toContain('find');
    });
  }

  test('a creation that is running is answered again instead of queued twice, and a finished one for 15 minutes', async () => {
    const projectId = freshId('twice');
    const w = world();
    const first = await request(projectId);
    const second = await requestProjectCreation(harness.pool, harness.boss, { organizationId: ORG, account: ACCOUNT }, {
      displayName: 'Other name', projectId, parent: null, billingAccount: null, defaultRegion: 'europe-west1',
      parentName: 'No organisation', billingAccountName: null,
    });
    expect(second).toMatchObject({ started: false, run: { id: first.id, displayName: 'Example project' } });
    await runToEnd(w, first.id);
    const third = await requestProjectCreation(harness.pool, harness.boss, { organizationId: ORG, account: ACCOUNT.toUpperCase() }, {
      displayName: 'Example project', projectId, parent: null, billingAccount: null, defaultRegion: 'europe-west1',
      parentName: 'No organisation', billingAccountName: null,
    });
    expect(third).toMatchObject({ started: false, run: { id: first.id, status: 'succeeded' } });
    expect(w.google.created).toHaveLength(1);
  });
});

describe('the account that asked', () => {
  test('another account signed in: the creation waits untouched, and goes on when the account that asked is back', async () => {
    const projectId = freshId('account');
    const w = world();
    const run = await request(projectId, { billingAccount: null });
    w.signedIn.account = OTHER_ACCOUNT;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'waiting', again: 30 });
    w.signedIn.account = null;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'waiting', again: 30 });
    expect(w.asked).toEqual([]);
    expect(await read(run.id)).toMatchObject({ status: 'running', step: 'queued', waiting: WAITING_FOR_WORKER });
    // The other account does not see it.
    expect(await readProjectCreation(harness.pool, { organizationId: ORG, account: OTHER_ACCOUNT }, { id: run.id })).toBeNull();
    expect(await readProjectCreation(harness.pool, { organizationId: ORG, account: OTHER_ACCOUNT })).toBeNull();

    w.signedIn.account = ACCOUNT.toUpperCase();
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(await read(run.id)).toMatchObject({ status: 'succeeded' });
    const [entry] = await auditFor(projectId, 'project_created');
    expect(entry!.details).toMatchObject({ startedBy: { kind: 'operator', name: ACCOUNT } });
  });
});

describe('each failure ends in a clear state', () => {
  test('Google refuses the create request: failed, nothing exists, Activity says why', async () => {
    const projectId = freshId('refused');
    const w = world();
    w.google.refuseCreate = new ProjectCreationRefused('Google will not create another project for now: a project limit is reached.', 'quota', undefined, 429);
    const run = await request(projectId);
    await runToEnd(w, run.id);
    expect(await read(run.id)).toMatchObject({
      status: 'failed', project: 'not_created', cloudTargetId: null, billing: 'pending',
      error: { kind: 'quota', message: 'Google will not create another project for now: a project limit is reached.', field: null },
    });
    expect(w.asked).toEqual(['create']);
    expect((await auditFor(projectId, 'project_created')).map(entry => entry.outcome)).toEqual(['refused']);
    expect(await targetsFor(projectId)).toEqual([]);
  });

  test('the ID turns out to be one of the account\'s own projects (no label of this creation): failed, nothing added', async () => {
    const projectId = freshId('own');
    const w = world();
    await w.google.requestProject({ projectId, displayName: 'Mine already', parent: null });
    const run = await request(projectId);
    await runToEnd(w, run.id);
    expect(await read(run.id)).toMatchObject({
      status: 'failed', project: 'not_created', error: { kind: 'id_taken', field: 'projectId', message: PROJECT_ID_OWNED_MESSAGE },
    });
    expect(await targetsFor(projectId)).toEqual([]);
  });

  test('Google keeps the operation running: the creation waits and says so, then ends as "does not know" after 30 minutes', async () => {
    const projectId = freshId('slow');
    const w = world();
    w.google.refuseOperation = new ProjectCreationRefused(
      'Google is still creating the project. Check your project list in a few minutes.', 'timeout', undefined, 504);
    const run = await request(projectId);
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'waiting', again: 15 });
    expect(await read(run.id)).toMatchObject({ status: 'running', step: 'creating', waiting: WAITING_FOR_GOOGLE, project: 'unknown' });
    expect(w.asked).toEqual(['create', 'wait']);
    // The next look does not ask Google to create it again.
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'waiting', again: 15 });
    expect(w.asked).toEqual(['create', 'wait', 'wait']);

    w.now.value += 31 * 60_000;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(await read(run.id)).toMatchObject({
      status: 'failed', project: 'unknown', waiting: null,
      error: { kind: 'unknown', message: 'Google is still creating the project. Check your project list in a few minutes.' },
    });
    expect((await auditFor(projectId, 'project_created')).map(entry => entry.outcome)).toEqual(['unknown']);
  });

  test('Google does not show the new project yet: the creation waits, then ends as created with a note to choose it', async () => {
    const projectId = freshId('unseen');
    const w = world();
    w.lifecycle.states.set(projectId, { state: 'NOT_VISIBLE', deleteTime: null });
    const run = await request(projectId);
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'waiting', again: 10 });
    expect(await read(run.id)).toMatchObject({
      status: 'running', step: 'adding', project: 'created', billing: 'linked', waiting: WAITING_FOR_NEW_PROJECT, cloudTargetId: null,
    });
    // Shown now: added on the next step, and the project is not created or linked again.
    w.lifecycle.states.delete(projectId);
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(await read(run.id)).toMatchObject({ status: 'succeeded', note: null, waiting: null });
    expect(w.asked.filter(kind => kind === 'create' || kind === 'billing')).toEqual(['create', 'billing']);

    const later = freshId('never-seen');
    const w2 = world();
    w2.lifecycle.states.set(later, { state: 'NOT_VISIBLE', deleteTime: null });
    const second = await request(later, { billingAccount: null });
    expect(await advanceProjectCreation(w2.deps, ORG, second.id)).toMatchObject({ outcome: 'waiting' });
    w2.now.value += 31 * 60_000;
    expect(await advanceProjectCreation(w2.deps, ORG, second.id)).toEqual({ outcome: 'settled' });
    expect(await read(second.id)).toMatchObject({ status: 'succeeded', project: 'created', cloudTargetId: null, note: NOT_ADDED_NOTE });
    expect((await auditFor(later, 'project_created')).map(entry => entry.outcome)).toEqual(['succeeded']);
  });

  test('the billing account is refused after the project exists: created, billing not linked with Google\'s reason', async () => {
    const projectId = freshId('nobilling');
    const w = world();
    w.google.refuseBilling = new ProjectCreationRefused('The billing account is closed.', 'billing', 'billingAccount', 400);
    const run = await request(projectId);
    await runToEnd(w, run.id);
    expect(await read(run.id)).toMatchObject({
      status: 'succeeded', project: 'created', billing: 'not_linked', billingReason: 'The billing account is closed.',
    });
    expect((await auditFor(projectId, 'project_created')).map(entry => [entry.outcome, entry.details.reason]))
      .toEqual([['partial', 'The billing account is closed.']]);
  });

  test('the sign-in ends while Google is asked whether it finished: the creation waits, the project is not asked for again', async () => {
    const projectId = freshId('signin');
    let signedOut = true;
    const w = world({
      creator: google => ({
        canCreateProjectsIn: parents => google.canCreateProjectsIn(parents),
        listBillingAccounts: () => google.listBillingAccounts(),
        accountHasProject: () => google.accountHasProject(),
        requestProject: input => google.requestProject(input),
        findCreatedProject: (id, marker) => google.findCreatedProject(id, marker),
        linkBillingAccount: (id, billing) => google.linkBillingAccount(id, billing),
        async waitForProject() {
          if (signedOut) throw new SignInRequiredError();
        },
      }),
    });
    const run = await request(projectId, { billingAccount: null });
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'waiting', again: 30 });
    expect((await read(run.id)).waiting).toMatch(/sign-in/);
    signedOut = false;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(w.google.created).toHaveLength(1);
    expect(await read(run.id)).toMatchObject({ status: 'succeeded', waiting: null });
  });

  describe('Soldeck itself keeps failing: after a few tries the creation ends with what is known', () => {
    async function stuckAt(failing: 'create' | 'billing', billingAccount: string | null, requested: boolean) {
      const projectId = freshId(`stuck-${failing}`);
      const w = world({
        creator: google => ({
          canCreateProjectsIn: parents => google.canCreateProjectsIn(parents),
          listBillingAccounts: () => google.listBillingAccounts(),
          accountHasProject: () => google.accountHasProject(),
          async requestProject(input) {
            if (failing === 'create') {
              if (requested) await google.requestProject(input).catch(() => undefined);
              throw new Error('connection reset');
            }
            return google.requestProject(input);
          },
          waitForProject: () => google.waitForProject(),
          async findCreatedProject() { return { found: 'none' as const, active: false }; },
          async linkBillingAccount() { throw new Error('connection reset'); },
        }),
      });
      const run = await request(projectId, { billingAccount });
      const failures = new Map<string, number>();
      for (let round = 0; round < 5; round++) {
        const again = await stepProjectCreation(w.deps, { organizationId: ORG, creationId: run.id }, failures, { maxUnexpectedFailures: 3 });
        if (again === null) break;
      }
      return { projectId, run: await read(run.id), audit: await auditFor(projectId, 'project_created') };
    }

    test('Google was asked to create it, but Soldeck never learned the answer: "check your project list"', async () => {
      const { run, audit } = await stuckAt('create', null, true);
      expect(run).toMatchObject({ status: 'failed', project: 'unknown', error: { kind: 'unknown', message: UNKNOWN_OUTCOME_MESSAGE } });
      expect(audit.map(entry => entry.outcome)).toEqual(['unknown']);
    });

    test('the project exists but billing could not be linked: created, billing not linked, link it in Billing', async () => {
      const { run, audit } = await stuckAt('billing', BILLING, true);
      // Linking failed before the project was added to Soldeck: the note says to choose it from the list.
      expect(run).toMatchObject({
        status: 'succeeded', project: 'created', billing: 'not_linked', billingReason: BILLING_NOT_LINKED_BY_SOLDECK,
        cloudTargetId: null, note: NOT_FINISHED_NOTE,
      });
      expect(audit.map(entry => entry.outcome)).toEqual(['partial']);
    });

    test('a creation that never reached Google: "nothing was created, try again"', async () => {
      const projectId = freshId('never-asked');
      const run = await request(projectId, { billingAccount: null });
      // The database refuses every save of the step.
      const w = world();
      const failing = { ...w.deps, signedInAccount: async () => { throw new Error('database is down'); } };
      const failures = new Map<string, number>();
      for (let round = 0; round < 5; round++) {
        if (await stepProjectCreation(failing, { organizationId: ORG, creationId: run.id }, failures, { maxUnexpectedFailures: 3 }) === null) break;
      }
      expect(await read(run.id)).toMatchObject({ status: 'failed', project: 'not_created', error: { kind: 'failed', message: NOT_STARTED_MESSAGE } });
      expect((await auditFor(projectId, 'project_created')).map(entry => entry.outcome)).toEqual(['failed']);
      expect(w.google.created).toEqual([]);
    });
  });
});

/** A Google port from the fake, with some calls replaced. */
function googleWith(google: FakeProjectCreationAdapter, overrides: Partial<ProjectCreationPort>): ProjectCreationPort {
  return {
    canCreateProjectsIn: parents => google.canCreateProjectsIn(parents),
    listBillingAccounts: () => google.listBillingAccounts(),
    accountHasProject: () => google.accountHasProject(),
    requestProject: input => google.requestProject(input),
    waitForProject: () => google.waitForProject(),
    linkBillingAccount: (projectId, billingAccount) => google.linkBillingAccount(projectId, billingAccount),
    findCreatedProject: (projectId, marker) => google.findCreatedProject(projectId, marker),
    ...overrides,
  };
}

const lost = () => new ProjectCreationRefused('Google Cloud did not answer. Try again in a minute.', 'unavailable', undefined, 503);
const readFailed = () => new Error('GCP API request could not be sent.');

describe('a lost answer from Google never ends as "ID taken" unless that is proved', () => {
  /**
   * Google accepted the first request but its answer was lost; the project shows only once Google
   * finished creating it (Google answers 403 to `projects.get` until then, which the adapter reads as "none").
   */
  function lostAnswerWorld(look: (visible: boolean) => 'none' | 'fail' | 'real') {
    const state = { visible: false, creates: 0, looks: 0 };
    const w = world({
      creator: google => googleWith(google, {
        async requestProject(input) {
          state.creates++;
          if (state.creates === 1) {
            await google.requestProject(input);
            throw lost();
          }
          return google.requestProject(input);
        },
        async findCreatedProject(id, marker) {
          state.looks++;
          const answer = look(state.visible);
          if (answer === 'fail') throw readFailed();
          return answer === 'none' ? { found: 'none', active: false } : google.findCreatedProject(id, marker);
        },
      }),
    });
    return { w, state };
  }

  test('"already exists" while the project is not shown yet: Soldeck waits and looks, without asking again, and finishes', async () => {
    const projectId = freshId('lost-answer');
    const { w, state } = lostAnswerWorld(visible => (visible ? 'real' : 'none'));
    const run = await request(projectId);
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'waiting', again: 30 });
    // 30 s later: not shown yet, asked again, Google says the ID is in use: Soldeck waits and says why.
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'waiting', again: 15 });
    expect(await read(run.id)).toMatchObject({ status: 'running', project: 'unknown', waiting: WAITING_FOR_ID_CHECK, cancellable: false });
    // Still not shown: Soldeck only looks, it does not send the create request again.
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'waiting', again: 15 });
    expect(state.creates).toBe(2);
    state.visible = true;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(await read(run.id)).toMatchObject({ status: 'succeeded', project: 'created', billing: 'linked', error: null });
    expect(state.creates).toBe(2);
    expect(w.google.linked).toEqual([{ projectId, billingAccount: BILLING }]);
    expect(await targetsFor(projectId)).toHaveLength(1);
  });

  test('the look after "already exists" fails: that is not an answer, Soldeck looks again', async () => {
    const projectId = freshId('lost-look');
    let failing = true;
    const { w } = lostAnswerWorld(() => (failing ? 'fail' : 'real'));
    const run = await request(projectId);
    await advanceProjectCreation(w.deps, ORG, run.id);
    // The look before asking again fails, and so does the next one.
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'waiting', again: 15, googleUnreachable: true });
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toMatchObject({ outcome: 'waiting', googleUnreachable: true });
    expect(await read(run.id)).toMatchObject({ status: 'running', waiting: WAITING_FOR_GOOGLE_READ, project: 'unknown' });
    failing = false;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(await read(run.id)).toMatchObject({ status: 'succeeded', project: 'created' });
  });

  test('"already exists" and the look fails right after asking again: Soldeck waits instead of saying "taken"', async () => {
    const projectId = freshId('lost-look-after');
    const { w, state } = lostAnswerWorld(visible => (visible ? 'real' : state.creates >= 2 ? 'fail' : 'none'));
    const run = await request(projectId);
    await advanceProjectCreation(w.deps, ORG, run.id);
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toMatchObject({ outcome: 'waiting', googleUnreachable: true });
    expect(await read(run.id)).toMatchObject({ status: 'running', project: 'unknown' });
  });

  test('"already exists" and the project Soldeck asked for never shows: "unknown" 30 minutes after the first request, never "taken"', async () => {
    const projectId = freshId('lost-never');
    const { w } = lostAnswerWorld(() => 'none');
    const run = await request(projectId);
    await advanceProjectCreation(w.deps, ORG, run.id);
    await advanceProjectCreation(w.deps, ORG, run.id);
    w.now.value += 29 * 60_000;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toMatchObject({ outcome: 'waiting' });
    w.now.value += 2 * 60_000;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(await read(run.id)).toMatchObject({
      status: 'failed', project: 'unknown', error: { kind: 'unknown', field: 'projectId', message: ID_IN_USE_UNKNOWN_MESSAGE },
    });
    expect((await auditFor(projectId, 'project_created')).map(entry => entry.outcome)).toEqual(['unknown']);
  });

  test('the first request is refused with "already exists": taken, even when the look fails (it cannot be this creation\'s project)', async () => {
    const projectId = freshId('taken-first');
    const w = world({
      creator: google => googleWith(google, {
        async requestProject() { throw new ProjectCreationRefused('That project ID is already taken.', 'id_taken', 'projectId', 409); },
        async findCreatedProject() { throw readFailed(); },
      }),
    });
    const run = await request(projectId);
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(await read(run.id)).toMatchObject({
      status: 'failed', project: 'not_created', error: { kind: 'id_taken', field: 'projectId', message: PROJECT_ID_TAKEN_MESSAGE },
    });
  });

  test('the project Soldeck asked for is found being deleted: created, not added, and the page says why', async () => {
    const projectId = freshId('deleting');
    const w = world({
      creator: google => googleWith(google, {
        async requestProject(input) {
          await google.requestProject(input);
          throw lost();
        },
        async findCreatedProject(id, marker) {
          return { ...(await google.findCreatedProject(id, marker)), active: false };
        },
      }),
    });
    const run = await request(projectId);
    await advanceProjectCreation(w.deps, ORG, run.id);
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(await read(run.id)).toMatchObject({
      status: 'succeeded', project: 'created', note: PROJECT_BEING_DELETED_NOTE, billing: 'not_linked', cloudTargetId: null,
    });
    expect(w.google.linked).toEqual([]);
    expect(await targetsFor(projectId)).toEqual([]);
    expect((await auditFor(projectId, 'project_created')).map(entry => entry.outcome)).toEqual(['partial']);
  });
});

describe('the 30 minutes count from the first request to Google', () => {
  test('a creation that waited 31 minutes for the worker is not ended at the first slow answer', async () => {
    const projectId = freshId('late-start');
    const w = world();
    w.google.refuseOperation = new ProjectCreationRefused(
      'Google is still creating the project. Check your project list in a few minutes.', 'timeout', undefined, 504);
    const run = await request(projectId, { billingAccount: null });
    w.now.value += 31 * 60_000;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'waiting', again: 15 });
    expect(await read(run.id)).toMatchObject({ status: 'running', waiting: WAITING_FOR_GOOGLE });
    w.google.refuseOperation = null;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(await read(run.id)).toMatchObject({ status: 'succeeded', project: 'created' });
  });

  test('asking Google again after a lost answer keeps the time of the first request', async () => {
    const projectId = freshId('first-request');
    const w = world({ creator: google => googleWith(google, { async requestProject() { throw lost(); } }) });
    const run = await request(projectId, { billingAccount: null });
    await advanceProjectCreation(w.deps, ORG, run.id);
    const first = (await harness.pool.query('SELECT google_requested_at FROM project_creations WHERE id = $1', [run.id])).rows[0].google_requested_at;
    w.now.value += 20 * 60_000;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'waiting', again: 30 });
    const after = (await harness.pool.query('SELECT google_requested_at FROM project_creations WHERE id = $1', [run.id])).rows[0].google_requested_at;
    expect(after).toEqual(first);
    w.now.value += 11 * 60_000;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(await read(run.id)).toMatchObject({ status: 'failed', project: 'unknown', error: { kind: 'unknown' } });
  });

  test('Google cannot be reached: Soldeck keeps looking for 30 minutes, waiting longer each time, then says it does not know', async () => {
    const projectId = freshId('outage');
    const w = world({
      creator: google => googleWith(google, {
        async requestProject(input) {
          await google.requestProject(input);
          throw lost();
        },
        async findCreatedProject() { throw readFailed(); },
      }),
    });
    const run = await request(projectId, { billingAccount: null });
    const failures = new Map<string, number>();
    const job = { organizationId: ORG, creationId: run.id };
    expect(await stepProjectCreation(w.deps, job, failures)).toBe(30);
    const waits: Array<number | null> = [];
    for (let round = 0; round < 12; round++) waits.push(await stepProjectCreation(w.deps, job, failures));
    // Far more than ten failed reads, and the creation still waits.
    expect(waits).toEqual([15, 30, 60, 120, 240, 240, 240, 240, 240, 240, 240, 240]);
    expect(await read(run.id)).toMatchObject({ status: 'running', waiting: WAITING_FOR_GOOGLE_READ });
    w.now.value += 31 * 60_000;
    expect(await stepProjectCreation(w.deps, job, failures)).toBeNull();
    expect(await read(run.id)).toMatchObject({
      status: 'failed', project: 'unknown', error: { kind: 'unknown', message: GOOGLE_UNREACHABLE_MESSAGE },
    });
  });
});

describe('a creation nobody carries does not wait for ever', () => {
  test('not started within 24 hours: ends "nothing was created" without asking Google, whoever is signed in', async () => {
    const projectId = freshId('stale');
    const w = world();
    const run = await request(projectId);
    w.signedIn.account = OTHER_ACCOUNT;
    w.now.value += 23 * 60 * 60_000;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'waiting', again: 30 });
    w.now.value += 2 * 60 * 60_000;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    w.signedIn.account = ACCOUNT;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(await read(run.id)).toMatchObject({
      status: 'failed', project: 'not_created', cancellable: false, error: { kind: 'failed', message: NOT_STARTED_IN_TIME_MESSAGE },
    });
    expect(w.asked).toEqual([]);
    expect(w.google.created).toEqual([]);
    expect((await auditFor(projectId, 'project_created')).map(entry => entry.outcome)).toEqual(['failed']);
  });

  test('asked Google, and the account stays away for 24 hours: ends with what is known', async () => {
    const projectId = freshId('away');
    const w = world({ creator: google => googleWith(google, { async requestProject() { throw lost(); } }) });
    const run = await request(projectId, { billingAccount: null });
    await advanceProjectCreation(w.deps, ORG, run.id);
    w.signedIn.account = OTHER_ACCOUNT;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'waiting', again: 30 });
    w.now.value += 25 * 60 * 60_000;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(await read(run.id)).toMatchObject({ status: 'failed', project: 'unknown', error: { kind: 'unknown', message: UNKNOWN_OUTCOME_MESSAGE } });
  });

  test('cancelled before Google is asked: nothing is created, Activity says so; after Google is asked it cannot be cancelled', async () => {
    const projectId = freshId('cancel');
    const w = world();
    const run = await request(projectId);
    expect(run.cancellable).toBe(true);
    const scope = { organizationId: ORG, account: ACCOUNT };
    // Another account cannot see it, so cannot cancel it either.
    expect(await cancelProjectCreation(harness.pool, { organizationId: ORG, account: OTHER_ACCOUNT }, run.id)).toBeNull();
    const cancelled = await cancelProjectCreation(harness.pool, { ...scope, account: ACCOUNT.toUpperCase() }, run.id);
    expect(cancelled).toMatchObject({ status: 'failed', project: 'not_created', cancellable: false, error: { kind: 'cancelled', message: CANCELLED_MESSAGE } });
    // The queued step finds it over and asks Google nothing.
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(w.asked).toEqual([]);
    expect((await auditFor(projectId, 'project_created')).map(entry => [entry.outcome, entry.details.reason])).toEqual([['cancelled', CANCELLED_MESSAGE]]);
    await expect(cancelProjectCreation(harness.pool, scope, run.id)).rejects.toBeInstanceOf(ProjectCreationNotCancellable);

    // Asked Google already: no longer cancellable.
    const asked = await request(freshId('cancel-late'), { billingAccount: null });
    const slow = world();
    slow.google.refuseOperation = new ProjectCreationRefused('Google is still creating the project.', 'timeout', undefined, 504);
    await advanceProjectCreation(slow.deps, ORG, asked.id);
    expect((await read(asked.id)).cancellable).toBe(false);
    await expect(cancelProjectCreation(harness.pool, scope, asked.id)).rejects.toBeInstanceOf(ProjectCreationNotCancellable);
    expect(await read(asked.id)).toMatchObject({ status: 'running' });
  });

  test('a cancel while a step holds the creation, before it asks Google: the step stops and asks nothing', async () => {
    const projectId = freshId('cancel-race');
    let cancelledMeanwhile = false;
    const w = world();
    const run = await request(projectId);
    const deps = {
      ...w.deps,
      // The cancel lands between the step's account check and its first request.
      signedInAccount: async () => {
        if (!cancelledMeanwhile) {
          cancelledMeanwhile = true;
          await cancelProjectCreation(harness.pool, { organizationId: ORG, account: ACCOUNT }, run.id);
        }
        return ACCOUNT;
      },
    };
    expect(await advanceProjectCreation(deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(w.asked).toEqual([]);
    expect(await read(run.id)).toMatchObject({ status: 'failed', error: { kind: 'cancelled' } });
  });
});

describe('the account is checked right before each call to Google', () => {
  test('the account changes while Google finishes the project: billing is not linked with the other account, and is once the account is back', async () => {
    const projectId = freshId('switch');
    const w = world({
      creator: google => googleWith(google, {
        async waitForProject() {
          w.asked.push('wait');
          w.signedIn.account = OTHER_ACCOUNT;
        },
        async linkBillingAccount(id, billing) {
          w.asked.push(`billing as ${w.signedIn.account}`);
          await google.linkBillingAccount(id, billing);
        },
      }),
    });
    const run = await request(projectId);
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'waiting', again: 30 });
    expect(w.asked).toEqual(['wait']);
    expect(await read(run.id)).toMatchObject({ status: 'running', project: 'created', billing: 'pending' });
    w.signedIn.account = ACCOUNT;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(w.asked).toEqual(['wait', `billing as ${ACCOUNT}`]);
    expect(await read(run.id)).toMatchObject({ status: 'succeeded', billing: 'linked' });
  });

  test('the account changes before the project is added: it is not registered with the other account', async () => {
    const projectId = freshId('switch-add');
    const w = world({
      creator: google => googleWith(google, {
        async linkBillingAccount(id, billing) {
          await google.linkBillingAccount(id, billing);
          w.signedIn.account = OTHER_ACCOUNT;
        },
      }),
    });
    const run = await request(projectId);
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'waiting', again: 30 });
    expect(await targetsFor(projectId)).toEqual([]);
    w.signedIn.account = ACCOUNT;
    expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'settled' });
    expect(await targetsFor(projectId)).toHaveLength(1);
  });
});

test('a step whose hold another step took meanwhile reports the creation as busy, not as over', async () => {
  const projectId = freshId('hold-taken');
  const w = world({
    creator: google => googleWith(google, {
      async waitForProject() {
        // This step's hold ran out and another step took the creation.
        await harness.pool.query('UPDATE project_creations SET worker_lease_token = gen_random_uuid() WHERE id = $1', [run.id]);
      },
    }),
  });
  const run = await request(projectId);
  expect(await advanceProjectCreation(w.deps, ORG, run.id)).toEqual({ outcome: 'busy', again: 15 });
  expect(await read(run.id)).toMatchObject({ status: 'running' });
});

describe('Activity shows a creation only where the creation itself is shown', () => {
  test('an entry with no project is the asking account\'s only; one with its project shows no billing account ID to another account', async () => {
    const refusedId = freshId('activity-refused');
    const w = world();
    w.google.refuseCreate = new ProjectCreationRefused('Google Cloud refused this for your Google account.', 'permission', undefined, 403);
    const refused = await request(refusedId);
    await runToEnd(w, refused.id);
    const createdId = freshId('activity-created');
    const w2 = world();
    const created = await request(createdId);
    await runToEnd(w2, created.id);

    // The web app's explorer for each account (apps/web/src/audit-log-api.ts), on this test's database.
    runtime.pool = harness.pool;
    const { getAuditLogExplorer } = await import('../apps/web/src/audit-log-api');
    const explorerOf = (account: string) => getAuditLogExplorer({ organizationId: ORG, actor: account, googleEmail: account });
    const creationEntries = async (account: string) => (await (await explorerOf(account)).query({ limit: 100 })).entries
      .filter(entry => entry.action === 'project_created' && [refusedId, createdId].includes(String(entry.details.projectId)));

    const mine = await creationEntries(ACCOUNT.toUpperCase());
    expect(mine.map(entry => entry.details.projectId).sort()).toEqual([createdId, refusedId].sort());
    expect(mine.every(entry => entry.details.billingAccount === BILLING)).toBe(true);

    const theirs = await creationEntries(OTHER_ACCOUNT);
    expect(theirs.map(entry => entry.details.projectId)).toEqual([createdId]);
    expect(theirs[0]!.details).not.toHaveProperty('billingAccount');
    expect(JSON.stringify(theirs)).not.toContain(BILLING);

    // The same through every other way Activity is read.
    const other = await explorerOf(OTHER_ACCOUNT);
    const refusedEntry = (await (await explorerOf(ACCOUNT)).query({ limit: 100 })).entries
      .find(entry => entry.details.projectId === refusedId)!;
    await expect(other.getAuditEntry(refusedEntry.id)).rejects.toThrow();
    expect(await other.visibleEntryIds()).not.toContain(refusedEntry.id);
    const createdEntry = theirs[0]!;
    expect(JSON.stringify(await other.getAuditEntry(createdEntry.id))).not.toContain(BILLING);
  });
});
