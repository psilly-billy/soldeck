import type { ActorContext } from '../packages/core/src/actor';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { forgetCopiedEnvironment } from '../apps/web/src/applications-api';
import { installRoute, type InstallService } from '../apps/web/src/install-api';
import { upsertService } from '../apps/web/src/managed-resources-api';
import {
  INSTALL_CONFLICT_CODE, INSTALL_CONFLICT_TRIGGER_SQLSTATE, installConflictFromDatabaseError, installConflictRefusal,
  LIVE_INSTALL_WINDOW_HOURS, shortInstallId,
} from '../packages/core/src';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src';
import { cloudAuditsAndTeardown } from '../packages/db/src/audit-teardown';
import {
  answerInstallCopy, answerOtherCopyStopped, ensureInstallIdentity, environmentInstallConflict, getInstallIdentity, installIdentitySummary,
  recordInstallConflict, replaceRecordsCopyWithDatabase, takeOverInstall,
} from '../packages/db/src/install-identity';
import { managedResources } from '../packages/db/src/managed-resources';
import { INSTALL_CONFLICT_SQLSTATE } from '../packages/db/src/migrations/047-install-id';
import { createHarness } from './harness';
import { withoutDefaultEnvironment } from './project-registration-fixtures';

type Harness = Awaited<ReturnType<typeof createHarness>>;
const org = DEFAULT_ORGANIZATION_ID;
const admin = { organizationId: org, actor: 'admin@example.test' };
const operator = { organizationId: org, actor: 'operator@example.test' };
const viewer = { organizationId: org, actor: 'viewer@example.test' };
const service = (name: string) => ({
  name, port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 1,
  ingress: 'private', computeDriver: 'cloud_run',
});

async function newTarget(harness: Harness, suffix: string) {
  const projectId = `to-${suffix}-${randomUUID().slice(0, 6)}`;
  const target = await harness.targets.register({ projectId, displayName: projectId, defaultRegion: 'us-central1' });
  // These tests add the environments themselves (an older Soldeck's project had none until opened).
  await withoutDefaultEnvironment(harness.pool, target.id);
  return target;
}

async function environmentIn(harness: Harness, cloudTargetId: string, name: string) {
  const store = applications(harness.pool, org);
  const app = await store.createApplication({ name: `App ${name} ${randomUUID().slice(0, 6)}` });
  return store.createEnvironment(app.id, { name, cloudTargetId, protectionTier: 'standard' });
}

/** Simulates the database being restored or copied: the next start sees a new fingerprint. */
let fingerprint = 100;
async function restore(harness: Harness) {
  fingerprint += 1;
  return ensureInstallIdentity(harness.pool, async () => `999:${fingerprint}`);
}

async function auditActions(harness: Harness, actions: string[]) {
  const { rows } = await harness.pool.query<{ action: string; actor: string; details: Record<string, unknown> }>(
    'SELECT action, actor, details FROM audit_log WHERE action = ANY ($1::text[]) ORDER BY id', [actions]);
  return rows;
}

function json(body: unknown, init: { method?: string } = {}) {
  return new Request('http://localhost/api', {
    method: init.method ?? 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function serviceFor(pool: Pool) {
  return async (actor: ActorContext): Promise<InstallService> => ({
    summary: () => installIdentitySummary(pool, actor.organizationId),
    takeOver: request => takeOverInstall(pool, actor, request),
    answerCopy: input => answerInstallCopy(pool, actor, input),
    replaceRecordsCopy: (environmentId, input) => replaceRecordsCopyWithDatabase(pool, actor, environmentId, input),
    otherCopyStopped: () => answerOtherCopyStopped(pool, actor),
  });
}

describe('one-click take-over and "No, this is a copy"', () => {
  let harness: Harness;
  beforeAll(async () => { harness = await createHarness(); }, 30_000);
  afterAll(async () => { await harness?.close(); }, 20_000);

  test('asks admins once there are candidates; one click takes over every previous install', async () => {
    const target = await newTarget(harness, 'all');
    const first = await getInstallIdentity(harness.pool);
    let summary = await installIdentitySummary(harness.pool, org);
    expect(summary).toMatchObject({ takeOverCandidates: [], askTakeOver: false, liveInstall: null, copyAnswer: null });

    // Two environments under the original install, then a restore; one more under the restored id, then a second restore.
    const a = await environmentIn(harness, target.id, 'alpha');
    const b = await environmentIn(harness, target.id, 'bravo');
    const firstRestore = await restore(harness);
    const c = await environmentIn(harness, target.id, 'charlie');
    const secondRestore = await restore(harness);
    expect(secondRestore.rotatedFrom).toBe(firstRestore.installId);

    summary = await installIdentitySummary(harness.pool, org);
    expect(summary.askTakeOver).toBe(true);
    expect(summary.takeOverCandidates).toEqual([
      { installId: first.installId, shortId: shortInstallId(first.installId), environmentCount: 2, environments: [
        expect.objectContaining({ environmentId: a.id, environmentName: 'alpha', projectId: target.projectId, cloudTargetId: target.id }),
        expect.objectContaining({ environmentId: b.id, environmentName: 'bravo' }),
      ] },
      { installId: firstRestore.installId, shortId: shortInstallId(firstRestore.installId), environmentCount: 1, environments: [
        expect.objectContaining({ environmentId: c.id, environmentName: 'charlie' }),
      ] },
    ]);

    // "No, this is a copy": no Soldeck role check, stops the prompt, stays reversible.
    await expect(answerInstallCopy(harness.pool, admin, { answer: 'maybe' })).rejects.toMatchObject({ status: 400 });
    summary = await answerInstallCopy(harness.pool, admin, { answer: 'copy' });
    expect(summary).toMatchObject({ askTakeOver: false, copyAnswer: { actor: admin.actor, answeredAt: expect.any(String) } });
    // Still locked.
    expect(await environmentInstallConflict(harness.pool, org, a.id)).toMatchObject({ kind: 'copied_database' });
    summary = await answerInstallCopy(harness.pool, admin, { answer: 'ask_again' });
    expect(summary).toMatchObject({ askTakeOver: true, copyAnswer: null });
    summary = await answerInstallCopy(harness.pool, admin, { answer: 'copy' });
    expect(summary.askTakeOver).toBe(false);

    // One click (no typed id), only with exactly the candidates the user saw. There is no role check:
    // a former "operator" gets the same stale-candidates refusal as anyone.
    await expect(takeOverInstall(harness.pool, operator, { all: true, expectedInstallIds: [first.installId] }))
      .rejects.toMatchObject({ status: 409, message: expect.stringContaining('changed since this page loaded') });
    await expect(takeOverInstall(harness.pool, admin, { all: true, expectedInstallIds: [first.installId] }))
      .rejects.toMatchObject({ status: 409, message: expect.stringContaining('changed since this page loaded') });
    summary = await takeOverInstall(harness.pool, admin, {
      all: true, expectedInstallIds: [firstRestore.installId.toUpperCase(), first.installId],
    });
    // The id most recently copied from is the install id again; the other counts as this install's own.
    expect(summary.installId).toBe(firstRestore.installId);
    expect(summary).toMatchObject({ conflicts: [], takeOverCandidates: [], askTakeOver: false, copyAnswer: null });
    const identity = await getInstallIdentity(harness.pool);
    expect(identity.ownPreviousInstallIds.sort()).toEqual([first.installId, secondRestore.installId].sort());
    for (const environment of [a, b, c]) expect(await environmentInstallConflict(harness.pool, org, environment.id)).toBeNull();
    // A new environment is not in conflict either.
    const fresh = await environmentIn(harness, target.id, 'delta');
    expect(await environmentInstallConflict(harness.pool, org, fresh.id)).toBeNull();

    const audit = await auditActions(harness, ['install_copy_confirmed', 'install_copy_answer_cleared', 'install_take_over']);
    expect(audit.map(row => row.action)).toEqual(['install_copy_confirmed', 'install_copy_answer_cleared', 'install_copy_confirmed', 'install_take_over']);
    expect(audit[0]).toMatchObject({ actor: admin.actor, details: { label: 'This is a copy', environmentCount: 3 } });
    expect(audit[3].details).toMatchObject({
      label: 'This install replaces the original', confirmation: 'one_click', environmentCount: 3,
      installId: firstRestore.installId, previousInstallId: secondRestore.installId, anotherInstallSeenAt: null,
    });
    expect((audit[3].details.installIds as string[]).sort()).toEqual([first.installId, firstRestore.installId].sort());

    await expect(takeOverInstall(harness.pool, admin, { all: true })).rejects.toMatchObject({ status: 409 });
    await expect(answerInstallCopy(harness.pool, admin, { answer: 'copy' })).rejects.toMatchObject({ status: 409 });
  });

  test('a later restore asks again, even after "this is a copy"', async () => {
    const target = await newTarget(harness, 'again');
    await environmentIn(harness, target.id, 'echo');
    await restore(harness);
    const answered = await answerInstallCopy(harness.pool, admin, { answer: 'copy' });
    expect(answered.askTakeOver).toBe(false);
    await environmentIn(harness, target.id, 'foxtrot');
    await restore(harness);
    const summary = await installIdentitySummary(harness.pool, org);
    expect(summary.takeOverCandidates).toHaveLength(answered.takeOverCandidates.length + 1);
    expect(summary).toMatchObject({ askTakeOver: true, copyAnswer: null });
  });
});

describe('another install seen recently: one click asks first', () => {
  let harness: Harness;
  beforeAll(async () => { harness = await createHarness(); }, 30_000);
  afterAll(async () => { await harness?.close(); }, 20_000);

  test('one click asks first (409 confirmation_required) on the server and the route; typing the id still works', async () => {
    const target = await newTarget(harness, 'live');
    const original = await getInstallIdentity(harness.pool);
    const environment = await environmentIn(harness, target.id, 'golf');
    await restore(harness);
    // The original install's state marker names it, but says nothing of when it last ran (its labels,
    // or a marker without a heartbeat): that is no sign that it runs, however often Soldeck sees it.
    expect(await recordInstallConflict(harness.pool, {
      environmentId: environment.id, kind: 'state_marker', otherInstallId: original.installId,
    })).toBe(true);
    expect((await installIdentitySummary(harness.pool, org)).liveInstall).toBeNull();
    // Google's time showed it running (a heartbeat in its marker), but outside the window: does not count.
    await recordInstallConflict(harness.pool, {
      environmentId: environment.id, kind: 'state_marker', otherInstallId: original.installId,
      seenRunningAt: new Date(Date.now() - (LIVE_INSTALL_WINDOW_HOURS + 1) * 3_600_000).toISOString(),
    });
    expect((await installIdentitySummary(harness.pool, org)).liveInstall).toBeNull();
    // An hour ago: it may still be running.
    const seenAt = new Date(Date.now() - 3_600_000).toISOString();
    await recordInstallConflict(harness.pool, {
      environmentId: environment.id, kind: 'state_marker', otherInstallId: original.installId, seenRunningAt: seenAt,
    });
    // A later sighting without a time keeps the time Google gave.
    await recordInstallConflict(harness.pool, { environmentId: environment.id, kind: 'state_marker', otherInstallId: original.installId });
    expect((await installIdentitySummary(harness.pool, org)).liveInstall?.lastSeenAt).toBe(seenAt);

    const summary = await installIdentitySummary(harness.pool, org);
    expect(summary.liveInstall).toMatchObject({ environmentCount: 1, windowHours: LIVE_INSTALL_WINDOW_HOURS, lastSeenAt: expect.any(String) });
    expect(summary.askTakeOver).toBe(true);

    // One click asks first (warning copied_database); nothing changes until it is confirmed.
    await expect(takeOverInstall(harness.pool, admin, { all: true })).rejects.toMatchObject({
      status: 409, code: 'confirmation_required',
      warnings: [{ code: 'copied_database', message: expect.stringContaining('may still be running') }],
    });
    await expect(takeOverInstall(harness.pool, admin, { all: true, confirmOverrides: ['state_bucket'] }))
      .rejects.toMatchObject({ code: 'confirmation_required' });

    const route = installRoute(serviceFor(harness.pool));
    const asked = await route.takeOver(json({ all: true, expectedInstallIds: [original.installId] }));
    expect(asked.status).toBe(409);
    expect(await asked.json()).toMatchObject({ code: 'confirmation_required',
      warnings: [{ code: 'copied_database', message: expect.stringContaining('Continue only if it has stopped for good') }] });
    expect(await environmentInstallConflict(harness.pool, org, environment.id)).toMatchObject({ kind: 'copied_database' });

    const read = await route.detail(new Request('http://localhost/api/install'));
    expect(read.status).toBe(200);

    const typed = await route.takeOver(json({ previousInstallId: shortInstallId(original.installId) }));
    expect(typed.status).toBe(200);
    expect(await typed.json()).toMatchObject({ installId: original.installId, liveInstall: null, takeOverCandidates: [] });
    const [entry] = await auditActions(harness, ['install_take_over']);
    expect(entry.details).toMatchObject({ confirmation: 'typed_install_id', anotherInstallSeenAt: expect.any(String) });
  });

  test('one click with the copied_database warning confirmed takes over and records the override', async () => {
    const target = await newTarget(harness, 'live-confirmed');
    const original = await getInstallIdentity(harness.pool);
    const environment = await environmentIn(harness, target.id, 'kilo');
    await restore(harness);
    expect(await recordInstallConflict(harness.pool, {
      environmentId: environment.id, kind: 'state_marker', otherInstallId: original.installId, seenRunningAt: new Date().toISOString(),
    })).toBe(true);
    expect((await installIdentitySummary(harness.pool, org)).liveInstall).not.toBeNull();

    const route = installRoute(serviceFor(harness.pool));
    const done = await route.takeOver(json({ all: true, confirmOverrides: ['copied_database'] }));
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ installId: original.installId, takeOverCandidates: [] });
    expect(await environmentInstallConflict(harness.pool, org, environment.id)).toBeNull();
    const entry = (await auditActions(harness, ['install_take_over'])).at(-1);
    expect(entry?.details).toMatchObject({ confirmation: 'one_click', confirmedWarnings: ['copied_database'] });
  });
});

describe('forgetting a copied environment\'s record', () => {
  let harness: Harness;
  let targetId: string;
  beforeAll(async () => {
    harness = await createHarness();
    targetId = (await newTarget(harness, 'forget')).id;
  }, 30_000);
  afterAll(async () => { await harness?.close(); }, 20_000);

  async function jobCount() {
    const { rows: [row] } = await harness.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM pgboss.job');
    return row.count;
  }

  test('removes only the record of a copied environment with managed resources; no jobs, no GCP calls', async () => {
    const copied = await environmentIn(harness, targetId, 'hotel');
    const normal = await environmentIn(harness, targetId, 'india');
    const managed = managedResources(harness.pool, harness.boss, admin);
    await managed.upsertService(copied.id, service('api'));
    await managed.upsertService(normal.id, service('web'));
    // The managed resource exists in GCP (it has been applied).
    await harness.pool.query(`UPDATE managed_resources SET status = 'healthy', applied_spec = spec WHERE environment_id = ANY ($1::uuid[])`,
      [[copied.id, normal.id]]);
    // Work recorded before the copy, which never ran here: an operation awaiting confirmation.
    await harness.pool.query(`INSERT INTO operations (organization_id, id, operation_type, ownership, resource_id, resource_name,
        cloud_target_id, environment_id, status, parameters, logs)
      VALUES ($1, gen_random_uuid(), 'db_restart', 'managed', gen_random_uuid(), 'api', $2, $3, 'awaiting_confirmation', '{}', '{}')`,
    [org, targetId, copied.id]);
    await restore(harness);
    const fresh = await environmentIn(harness, targetId, 'juliet');
    await harness.pool.query(`UPDATE environments SET install_id = (SELECT install_id FROM soldeck_install) WHERE id = $1`, [normal.id]);
    expect(await environmentInstallConflict(harness.pool, org, copied.id)).toMatchObject({ kind: 'copied_database' });
    expect(await environmentInstallConflict(harness.pool, org, normal.id)).toBeNull();

    const jobsBefore = await jobCount();
    const store = (actor: typeof admin | typeof operator | typeof viewer) => applications(harness.pool, actor);
    const get = async (actor: Parameters<typeof applications>[1]) => applications(harness.pool, actor);

    // (b) A normal environment is refused (tear down first), with or without resources.
    for (const environment of [normal, fresh]) {
      const response = await forgetCopiedEnvironment(environment.id, json({ confirmationText: environment.name }), get);
      expect(response.status).toBe(409);
      expect((await response.json()).error).toContain('tear down its resources first');
    }
    // The ordinary delete cannot remove the copied one while the work recorded before the copy is open.
    await expect(store(admin).deleteEnvironment(copied.id, { confirmationText: 'hotel' }, new Set(['copied_database', 'in_use'])))
      .rejects.toThrow(/Wait for active operations/);

    // Wrong confirmation.
    expect((await forgetCopiedEnvironment(copied.id, json({ confirmationText: 'HOTEL' }), get)).status).toBe(400);

    // (a) Works on the copied environment with managed resources. (c) No Soldeck role check.
    const response = await forgetCopiedEnvironment(copied.id, json({ confirmationText: 'hotel' }), get);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      forgotten: true, environmentId: copied.id, cloudTargetId: targetId, projectConnected: true, remainingEnvironments: 2,
    });
    expect((await harness.pool.query('SELECT 1 FROM environments WHERE id = $1', [copied.id])).rowCount).toBe(0);
    expect((await harness.pool.query('SELECT 1 FROM managed_resources WHERE environment_id = $1', [copied.id])).rowCount).toBe(0);
    expect((await harness.pool.query('SELECT 1 FROM structural_changes WHERE environment_id = $1', [copied.id])).rowCount).toBe(0);
    expect((await harness.pool.query('SELECT 1 FROM environment_teardowns WHERE environment_id = $1', [copied.id])).rowCount).toBe(0);
    const { rows: open } = await harness.pool.query(`SELECT status FROM operations WHERE environment_id = $1
      AND status IN ('awaiting_confirmation', 'queued', 'running')`, [copied.id]);
    expect(open).toEqual([]);
    // Nothing queued (no teardown, no apply). The store has no cloud adapter at all, so it cannot call GCP.
    expect(await jobCount()).toBe(jobsBefore);
    // The other environments are untouched.
    expect((await harness.pool.query('SELECT 1 FROM managed_resources WHERE environment_id = $1', [normal.id])).rowCount).toBe(1);
    const [entry] = await auditActions(harness, ['environment_record_forgotten']);
    expect(entry.details).toMatchObject({
      name: 'hotel', conflictKind: 'copied_database', managedResourceRecords: 1, cloudResourcesChanged: false,
    });
  }, 30_000);

  test('(d) every other change to a copied environment asks first (copied_database)', async () => {
    const environment = await environmentIn(harness, targetId, 'kilo');
    await restore(harness);
    const managed = managedResources(harness.pool, harness.boss, admin);
    const asked = { status: 409, code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'copied_database' })] };
    await expect(managed.upsertService(environment.id, service('api'))).rejects.toMatchObject(asked);
    await expect(cloudAuditsAndTeardown(harness.pool, harness.boss, admin).requestTeardown(environment.id, undefined, new Set(['permanent_delete']))).rejects.toMatchObject(asked);
    await expect(applications(harness.pool, admin).deleteEnvironment(environment.id, { confirmationText: 'kilo' }))
      .rejects.toMatchObject(asked);
    // The guard trigger stays the backstop for a write nobody confirmed.
    await expect(harness.pool.query(`INSERT INTO environment_teardowns (organization_id, environment_id, status)
      VALUES ($1, $2, 'planning')`, [org, environment.id])).rejects.toMatchObject({ code: INSTALL_CONFLICT_SQLSTATE });
  });

  test('the last environment of a connected project can be forgotten', async () => {
    const target = await newTarget(harness, 'last');
    const only = await environmentIn(harness, target.id, 'lima');
    await restore(harness);
    const result = await applications(harness.pool, admin).forgetCopiedEnvironment(only.id, { confirmationText: 'lima' });
    expect(result).toMatchObject({ projectConnected: true, remainingEnvironments: 0, cloudTargetId: target.id });
  });
});

describe('the guard trigger\'s refusal through a real route', () => {
  let harness: Harness;
  beforeAll(async () => { harness = await createHarness(); }, 30_000);
  afterAll(async () => { await harness?.close(); }, 20_000);

  /**
   * A pool on which the explicit install-conflict checks see nothing, so the request reaches the
   * INSERT and the database trigger (the backstop) is what refuses it.
   */
  function withoutExplicitChecks(pool: Pool): Pool {
    const blind = (sql: unknown) => {
      const text = typeof sql === 'string' ? sql : (sql as { text?: string } | null)?.text ?? '';
      return text.includes('soldeck_environment_install_conflict(');
    };
    const wrap = <T extends Pool | PoolClient>(target: T): T => new Proxy(target, {
      get(object, property) {
        if (property === 'query') {
          return (sql: unknown, ...rest: unknown[]) => blind(sql)
            ? Promise.resolve({ rows: [], rowCount: 0 })
            : (object.query as (...args: unknown[]) => unknown)(sql, ...rest);
        }
        if (property === 'connect') return async () => wrap(await (object as Pool).connect());
        const value = Reflect.get(object, property);
        return typeof value === 'function' ? value.bind(object) : value;
      },
    });
    return wrap(pool);
  }

  test('answers 409 with the plain refusal and code install_conflict, not 500', async () => {
    const target = await newTarget(harness, 'trigger');
    const original = await getInstallIdentity(harness.pool);
    const environment = await environmentIn(harness, target.id, 'mike');
    await restore(harness);
    const pool = withoutExplicitChecks(harness.pool);
    const response = await upsertService(environment.id, json(service('api')),
      async actor => managedResources(pool, harness.boss, actor));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: installConflictRefusal(original.installId), code: INSTALL_CONFLICT_CODE });
    expect((await harness.pool.query('SELECT 1 FROM structural_changes WHERE environment_id = $1', [environment.id])).rowCount).toBe(0);
  });

  test('the SQLSTATE the web app translates is the one the trigger raises', () => {
    expect(INSTALL_CONFLICT_TRIGGER_SQLSTATE).toBe(INSTALL_CONFLICT_SQLSTATE);
    expect(installConflictFromDatabaseError({ code: 'SD409', detail: 'state_marker:abc' })).toMatchObject({
      status: 409, code: INSTALL_CONFLICT_CODE, conflict: { kind: 'state_marker', otherInstallId: 'abc' },
    });
    expect(installConflictFromDatabaseError({ code: '23505', detail: 'x' })).toBeNull();
    expect(installConflictFromDatabaseError(new Error('boom'))).toBeNull();
  });
});

describe('pnpm doctor --take-over', () => {
  let harness: Harness;
  beforeAll(async () => { harness = await createHarness(); }, 30_000);
  afterAll(async () => { await harness?.close(); }, 20_000);

  function terminal(answers: (string | null)[], interactive = true) {
    const output: string[] = [];
    const questions: string[] = [];
    return {
      output, questions,
      io: {
        interactive,
        print: (line: string) => { output.push(line); },
        ask: async (question: string) => { questions.push(question); return answers.shift() ?? null; },
      },
    };
  }
  const options = (yes = false) => ({ organizationId: org, actorName: 'pnpm doctor --take-over (tester)', yes });

  test('nothing to take over', async () => {
    const { runDoctorTakeOver } = await import('../scripts/soldeck/take-over');
    const { io, output } = terminal([]);
    expect(await runDoctorTakeOver(harness.pool, io, options())).toBe(0);
    expect(output.join('\n')).toContain('There is nothing to take over.');
  });

  test('prints what it found, asks y/N (default No), refuses non-interactive stdin without --yes, then takes over', async () => {
    const { runDoctorTakeOver } = await import('../scripts/soldeck/take-over');
    const target = await newTarget(harness, 'doctor');
    const original = await getInstallIdentity(harness.pool);
    await environmentIn(harness, target.id, 'november');
    await environmentIn(harness, target.id, 'oscar');
    await restore(harness);

    // Enter (default No) and "n" both cancel.
    for (const answer of ['', 'n', null]) {
      const run = terminal([answer]);
      expect(await runDoctorTakeOver(harness.pool, run.io, options())).toBe(1);
      expect(run.questions).toEqual(['Take over all 2 environments? [y/N] ']);
      const text = run.output.join('\n');
      expect(text).toContain(`install ${shortInstallId(original.installId)}: 2 environments: november (${target.projectId}), oscar (${target.projectId})`);
      expect(text).toContain('Only do this if the original install is no longer running');
      expect(text).toContain('Cancelled. Nothing changed.');
    }
    // Non-interactive stdin without --yes: refused, and says so.
    const piped = terminal([], false);
    expect(await runDoctorTakeOver(harness.pool, piped.io, options())).toBe(1);
    expect(piped.questions).toEqual([]);
    expect(piped.output.at(-1)).toContain('stdin is not a terminal');
    expect(await environmentInstallConflict(harness.pool, org, (await installIdentitySummary(harness.pool, org)).takeOverCandidates[0].environments[0].environmentId))
      .toMatchObject({ kind: 'copied_database' });

    const yes = terminal(['y']);
    expect(await runDoctorTakeOver(harness.pool, yes.io, options())).toBe(0);
    expect(yes.output.at(-1)).toBe(`Taken over. This install's id is now ${original.installId}. Recorded in Activity.`);
    const [entry] = await auditActions(harness, ['install_take_over']);
    expect(entry).toMatchObject({ actor: 'pnpm doctor --take-over (tester)', details: { confirmation: 'one_click', environmentCount: 2 } });
  });

  test('--yes confirms without a terminal; a recent live marker still requires typing the id', async () => {
    const { runDoctorTakeOver } = await import('../scripts/soldeck/take-over');
    const target = await newTarget(harness, 'doctor-live');
    const original = await getInstallIdentity(harness.pool);
    const environment = await environmentIn(harness, target.id, 'papa');
    await restore(harness);
    // A resource labelled with its id that Google created just now.
    await recordInstallConflict(harness.pool, { environmentId: environment.id, kind: 'resource_label', otherInstallId: original.installId,
      seenRunningAt: new Date().toISOString() });

    const piped = terminal([], false);
    expect(await runDoctorTakeOver(harness.pool, piped.io, options(true))).toBe(1);
    expect(piped.output.join('\n')).toContain('Warning: Another Soldeck install was seen running on one of these environments');
    expect(piped.output.at(-1)).toContain('type the previous install id');

    const wrongThenNothing = terminal(['y']);
    expect(await runDoctorTakeOver(harness.pool, wrongThenNothing.io, options(true))).toBe(1);
    expect(wrongThenNothing.questions[0]).toContain(`Type the previous install id (${shortInstallId(original.installId)})`);
    expect(wrongThenNothing.output.at(-1)).toContain('Not taken over: That is not the previous install id');

    const typed = terminal([shortInstallId(original.installId)]);
    expect(await runDoctorTakeOver(harness.pool, typed.io, options(true))).toBe(0);
    expect(await environmentInstallConflict(harness.pool, org, environment.id)).toBeNull();
    const entries = await auditActions(harness, ['install_take_over']);
    // One entry per project of the take-over; the time another install was seen is on the entry of
    // the project where it was seen, and the entries of one click come in no fixed order.
    const typedEntries = entries.filter(entry => (entry.details as { confirmation?: string }).confirmation === 'typed_install_id');
    expect(typedEntries.length).toBeGreaterThan(0);
    expect(typedEntries.map(entry => entry.details)).toContainEqual(expect.objectContaining({ anotherInstallSeenAt: expect.any(String) }));

    // Without a live marker, --yes needs no terminal. (The marker above would still count after the
    // next restore, because papa's install is then a candidate again.)
    await harness.pool.query('DELETE FROM environment_install_conflicts');
    const other = await newTarget(harness, 'doctor-yes');
    await environmentIn(harness, other.id, 'quebec');
    await restore(harness);
    const yes = terminal([], false);
    expect(await runDoctorTakeOver(harness.pool, yes.io, options(true))).toBe(0);
    expect(yes.questions).toEqual([]);
  });

  test('usage text names --take-over and --yes; the duplicated organization id matches', async () => {
    const { execFileSync } = await import('node:child_process');
    const help = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/soldeck/doctor.ts', '--help'], { encoding: 'utf8' });
    expect(help).toContain('pnpm doctor --take-over [--yes]');
    expect(help).toContain('--yes           confirm --take-over without the question');
    const checks = await import('../scripts/soldeck/checks');
    expect(checks.takeOverFromTerminal).toBeTypeOf('function');
    const source = (await import('node:fs')).readFileSync('scripts/soldeck/checks.ts', 'utf8');
    expect(source).toContain(`const DEFAULT_ORGANIZATION_ID = '${org}'`);
  }, 30_000);
});
