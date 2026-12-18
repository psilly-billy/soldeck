import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, test, vi } from 'vitest';
import type { GoogleProjectLifecycle } from '../packages/core/src/project-deletion';
import { linkedRequest } from './access-cookie';
import { createTestDatabase, type TestDatabase } from './test-database';

const BASE = 'http://127.0.0.1:3999';
const PROJECT_A = 'example-install-a-0001';
const PROJECT_B = 'example-install-b-0002';
const PROJECT_C = 'example-install-c-0003';

let database: TestDatabase;
let pool: Pool;
let stop: () => Promise<void>;
let organizationId: string;

interface Seeded {
  targetId: string;
  environmentId: string;
}

let projA: Seeded;
let projB: Seeded;
let projC: Seeded;
const googleStates = new Map<string, GoogleProjectLifecycle['state']>();

async function seedProject(projectId: string, label: string): Promise<Seeded> {
  const { cloudTargets, applications } = await import('../packages/db/src/index');
  const { getRuntime } = await import('../apps/web/src/runtime');
  const { boss } = await getRuntime();
  const target = await cloudTargets(pool, boss, organizationId).register({
    projectId,
    displayName: `${label} Project`,
    defaultRegion: 'europe-west1',
  });
  const environment = await applications(pool, organizationId).createProjectEnvironment(target.id, {
    name: `${label.toLowerCase()}-env`,
    protectionTier: 'standard',
  });
  return { targetId: target.id, environmentId: environment.id };
}

const DEFAULT_ACCOUNT = 'you@example.com';
let signedInAs = DEFAULT_ACCOUNT;

/** Signs another Google account in for the requests that follow. Reset before every test. */
async function signInAs(email: string) {
  const { FakeAccountAccessAdapter } = await import('../packages/core/src/fakes/gcp-permissions');
  const { createMemoryGoogleSessionStore, setGoogleSessionDependencies } = await import('../apps/web/src/google-session');
  const accounts = new FakeAccountAccessAdapter();
  accounts.account = email;
  setGoogleSessionDependencies({ accounts, store: createMemoryGoogleSessionStore(email) });
  signedInAs = email;
}

/** What the signed-in account reaches from here on. */
async function setVisibleProjects(visibleA: boolean, visibleB: boolean, visibleC = false) {
  const { expireProjectReach } = await import('../packages/db/src/project-reach');
  googleStates.set(PROJECT_A, visibleA ? 'ACTIVE' : 'NOT_VISIBLE');
  googleStates.set(PROJECT_B, visibleB ? 'ACTIVE' : 'NOT_VISIBLE');
  googleStates.set(PROJECT_C, visibleC ? 'ACTIVE' : 'NOT_VISIBLE');
  await expireProjectReach(pool, signedInAs);
}

async function resetInstallState() {
  await pool.query('DELETE FROM environment_install_conflicts');
  await pool.query(
    `UPDATE environments SET install_id = (SELECT install_id FROM soldeck_install WHERE singleton)
     WHERE organization_id = $1`,
    [organizationId],
  );
}

beforeAll(async () => {
  database = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
  vi.stubEnv('DATABASE_URL', database.url);
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const { getRuntime } = await import('../apps/web/src/runtime');
  const runtime = await getRuntime();
  pool = runtime.pool;
  stop = async () => {
    await runtime.boss.stop({ close: true }).catch(() => {});
    await pool.end().catch(() => {});
  };
  organizationId = (await import('../packages/db/src/index')).DEFAULT_ORGANIZATION_ID;
  projA = await seedProject(PROJECT_A, 'Alpha');
  projB = await seedProject(PROJECT_B, 'Beta');
  projC = await seedProject(PROJECT_C, 'Gamma');
  const { setProjectScopeDependencies } = await import('../apps/web/src/project-scope');
  setProjectScopeDependencies(async () => ({
    pool,
    probe: { readProject: async projectId => ({ state: googleStates.get(projectId) ?? 'NOT_VISIBLE', deleteTime: null }) },
  }));
});

beforeEach(async () => {
  await signInAs(DEFAULT_ACCOUNT);
});

afterAll(async () => {
  const { setProjectScopeDependencies } = await import('../apps/web/src/project-scope');
  setProjectScopeDependencies(null);
  (await import('../apps/web/src/google-session')).setGoogleSessionDependencies(null);
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
});

describe('install identity account scoping', () => {
  test('only hidden environments foreign: summary, liveInstall, copy-answer, take-over and Activity reveal nothing', async () => {
    const installRoute = await import('../apps/web/src/app/api/install/route');
    const copyAnswerRoute = await import('../apps/web/src/app/api/install/copy-answer/route');
    const takeOverRoute = await import('../apps/web/src/app/api/install/take-over/route');
    const activityRoute = await import('../apps/web/src/app/api/activity/route');

    await resetInstallState();
    await setVisibleProjects(true, false);

    const foreignInstallId = randomUUID();
    await pool.query(
      `UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = $3`,
      [organizationId, foreignInstallId, projB.environmentId],
    );
    await pool.query(
      `INSERT INTO environment_install_conflicts (organization_id, environment_id, kind, other_install_id, first_detected_at, last_detected_at, evidence)
       VALUES ($1, $2, 'state_marker', $3, clock_timestamp(), clock_timestamp(), jsonb_build_object('seenRunningAt', clock_timestamp()))`,
      [organizationId, projB.environmentId, foreignInstallId],
    );

    const getRes = await installRoute.GET(linkedRequest(`${BASE}/api/install`));
    expect(getRes.status).toBe(200);
    const getBody = await getRes.text();
    const getJson = JSON.parse(getBody) as {
      askTakeOver: boolean;
      takeOverCandidates: unknown[];
      liveInstall: unknown;
      conflicts: unknown[];
    };
    expect(getJson.askTakeOver).toBe(false);
    expect(getJson.takeOverCandidates).toEqual([]);
    expect(getJson.liveInstall).toBeNull();
    expect(getJson.conflicts).toEqual([]);
    expect(getBody).not.toContain(foreignInstallId);
    expect(getBody).not.toContain('beta-env');

    const copyRes = await copyAnswerRoute.POST(
      linkedRequest(`${BASE}/api/install/copy-answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer: 'copy' }),
      }),
    );
    const copyBody = await copyRes.text();
    expect(copyRes.status).toBe(409);
    expect(copyBody).not.toContain(foreignInstallId);
    expect(copyBody).not.toContain('beta-env');

    const takeOverAllRes = await takeOverRoute.POST(
      linkedRequest(`${BASE}/api/install/take-over`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true }),
      }),
    );
    expect(takeOverAllRes.status).toBe(409);

    const takeOverTypedRes = await takeOverRoute.POST(
      linkedRequest(`${BASE}/api/install/take-over`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ previousInstallId: foreignInstallId }),
      }),
    );
    expect(takeOverTypedRes.status).toBe(409);

    const actRes = await activityRoute.GET(linkedRequest(`${BASE}/api/activity`));
    const actBody = await actRes.text();
    expect(actRes.status).toBe(200);
    expect(actBody).not.toContain('install_copy_confirmed');
    expect(actBody).not.toContain('install_take_over');
    expect(actBody).not.toContain(foreignInstallId);

    // The hidden environment stays untouched so an account that can reach it still gets prompted.
    await setVisibleProjects(false, true);
    const bGetRes = await installRoute.GET(linkedRequest(`${BASE}/api/install`));
    const bJson = await bGetRes.json() as {
      askTakeOver: boolean;
      takeOverCandidates: Array<{ installId: string; environmentCount: number }>;
      liveInstall: { environmentCount: number } | null;
    };
    expect(bJson.askTakeOver).toBe(true);
    expect(bJson.takeOverCandidates).toHaveLength(1);
    expect(bJson.takeOverCandidates[0]).toMatchObject({ installId: foreignInstallId, environmentCount: 1 });
    expect(bJson.liveInstall).toMatchObject({ environmentCount: 1 });
  });

  test('shared previous install id: a copy answer covers only reachable environments; a take-over covers the install and tells only what the account can see', async () => {
    const installRoute = await import('../apps/web/src/app/api/install/route');
    const copyAnswerRoute = await import('../apps/web/src/app/api/install/copy-answer/route');
    const takeOverRoute = await import('../apps/web/src/app/api/install/take-over/route');
    const activityRoute = await import('../apps/web/src/app/api/activity/route');
    const { environmentInstallConflict, LIVE_INSTALL_ELSEWHERE_WARNING } = await import('../packages/db/src/install-identity');

    await resetInstallState();
    await setVisibleProjects(true, false);

    const sharedForeignId = randomUUID();
    await pool.query(
      `UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = ANY($3::uuid[])`,
      [organizationId, sharedForeignId, [projA.environmentId, projB.environmentId]],
    );
    // Live install conflict exists ONLY on hidden projB.
    await pool.query(
      `INSERT INTO environment_install_conflicts (organization_id, environment_id, kind, other_install_id, first_detected_at, last_detected_at, evidence)
       VALUES ($1, $2, 'state_marker', $3, clock_timestamp(), clock_timestamp(), jsonb_build_object('seenRunningAt', clock_timestamp()))`,
      [organizationId, projB.environmentId, sharedForeignId],
    );

    // Account seeing only projA sees environmentCount = 1 and liveInstall = null.
    const aBefore = await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json() as {
      askTakeOver: boolean;
      takeOverCandidates: Array<{ installId: string; environmentCount: number; environments: Array<{ environmentId: string }> }>;
      liveInstall: unknown;
    };
    expect(aBefore.askTakeOver).toBe(true);
    expect(aBefore.takeOverCandidates).toEqual([
      expect.objectContaining({
        installId: sharedForeignId,
        environmentCount: 1,
        environments: [expect.objectContaining({ environmentId: projA.environmentId })],
      }),
    ]);
    expect(aBefore.liveInstall).toBeNull();

    // Answering "copy" while only projA is reachable suppresses the prompt for projA only.
    const aCopyRes = await copyAnswerRoute.POST(
      linkedRequest(`${BASE}/api/install/copy-answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer: 'copy' }),
      }),
    );
    expect(aCopyRes.status).toBe(200);
    expect((await aCopyRes.json() as { askTakeOver: boolean }).askTakeOver).toBe(false);

    const { rows: [copyAudit] } = await pool.query<{ details: { environmentCount: number } }>(
      `SELECT details FROM audit_log WHERE action = 'install_copy_confirmed' ORDER BY id DESC LIMIT 1`,
    );
    expect(copyAudit.details.environmentCount).toBe(1);

    // Account seeing projB still gets the prompt for projB (not suppressed by projA's copy answer).
    await setVisibleProjects(false, true);
    const bAfterACopy = await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json() as {
      askTakeOver: boolean;
      copyAnswer: unknown;
      liveInstall: { environmentCount: number } | null;
    };
    expect(bAfterACopy.askTakeOver).toBe(true);
    expect(bAfterACopy.copyAnswer).toBeNull();
    expect(bAfterACopy.liveInstall).toMatchObject({ environmentCount: 1 });

    // If projB also answers "copy", projA clearing with "ask_again" must not clear projB's answer.
    const bCopyRes = await copyAnswerRoute.POST(
      linkedRequest(`${BASE}/api/install/copy-answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer: 'copy' }),
      }),
    );
    expect(bCopyRes.status).toBe(200);
    expect((await bCopyRes.json() as { askTakeOver: boolean }).askTakeOver).toBe(false);

    await setVisibleProjects(true, false);
    const aAskAgainRes = await copyAnswerRoute.POST(
      linkedRequest(`${BASE}/api/install/copy-answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer: 'ask_again' }),
      }),
    );
    expect(aAskAgainRes.status).toBe(200);
    expect((await aAskAgainRes.json() as { askTakeOver: boolean }).askTakeOver).toBe(true);

    await setVisibleProjects(false, true);
    expect((await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json() as { askTakeOver: boolean }).askTakeOver).toBe(false);

    // Clear projB's copy answer before testing take-over.
    await copyAnswerRoute.POST(
      linkedRequest(`${BASE}/api/install/copy-answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer: 'ask_again' }),
      }),
    );

    // The account that reaches only projA takes over with one click. Another install was seen
    // recently, on the Environment it cannot reach: it is asked first, in a sentence with no number.
    await setVisibleProjects(true, false);
    const takeOver = (body: unknown) => takeOverRoute.POST(linkedRequest(`${BASE}/api/install/take-over`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));
    const aAsked = await takeOver({ all: true, expectedInstallIds: [sharedForeignId] });
    expect(aAsked.status).toBe(409);
    const aAskedText = await aAsked.text();
    expect(JSON.parse(aAskedText)).toMatchObject({ code: 'confirmation_required' });
    expect(aAskedText).toContain(LIVE_INSTALL_ELSEWHERE_WARNING);
    expect(aAskedText).not.toContain('of these environments');
    for (const hiddenText of ['beta-env', PROJECT_B, projB.targetId, projB.environmentId]) expect(aAskedText).not.toContain(hiddenText);
    expect(await environmentInstallConflict(pool, organizationId, projA.environmentId)).toMatchObject({ kind: 'copied_database' });

    const aTakeOverRes = await takeOver({ all: true, expectedInstallIds: [sharedForeignId], confirmOverrides: ['copied_database'] });
    expect(aTakeOverRes.status).toBe(200);
    const aTakeOverText = await aTakeOverRes.text();
    expect(JSON.parse(aTakeOverText)).toMatchObject({ installId: sharedForeignId, askTakeOver: false, takeOverCandidates: [], conflicts: [] });
    for (const hiddenText of ['beta-env', PROJECT_B, projB.targetId, projB.environmentId]) expect(aTakeOverText).not.toContain(hiddenText);

    // The install id belongs to the install, and it is the id the marker in each Environment's state
    // bucket names: both Environments keep it, this install has it again, neither is in conflict.
    const { rows: environments } = await pool.query<{ installId: string }>(
      `SELECT install_id::text AS "installId" FROM environments WHERE organization_id = $1 AND id = ANY($2::uuid[])`,
      [organizationId, [projA.environmentId, projB.environmentId]],
    );
    expect(environments.map(row => row.installId)).toEqual([sharedForeignId, sharedForeignId]);
    const { rows: [install] } = await pool.query<{ installId: string }>(
      `SELECT install_id::text AS "installId" FROM soldeck_install WHERE singleton`,
    );
    expect(install.installId).toBe(sharedForeignId);
    expect(await environmentInstallConflict(pool, organizationId, projA.environmentId)).toBeNull();
    expect(await environmentInstallConflict(pool, organizationId, projB.environmentId)).toBeNull();

    // Activity has one row per covered project, each counting only that project's Environments.
    const { rows: takeOverAudits } = await pool.query<{ cloudTargetId: string | null; details: Record<string, unknown> }>(
      `SELECT cloud_target_id::text AS "cloudTargetId", details FROM audit_log
       WHERE action = 'install_take_over' AND details->>'installId' = $1 ORDER BY cloud_target_id`,
      [sharedForeignId],
    );
    expect(takeOverAudits).toHaveLength(2);
    const auditByTarget = new Map(takeOverAudits.map(row => [row.cloudTargetId, row.details]));
    expect(auditByTarget.get(projA.targetId)).toMatchObject({
      environmentCount: 1, anotherInstallSeenAt: null, installIds: [sharedForeignId], confirmedWarnings: ['copied_database'],
    });
    // The other install was seen in projB: only projB's entry says when.
    expect(auditByTarget.get(projB.targetId)).toMatchObject({
      environmentCount: 1, anotherInstallSeenAt: expect.any(String), installIds: [sharedForeignId], confirmedWarnings: ['copied_database'],
      coveredWhileHiddenFromActor: true,
    });
    for (const row of takeOverAudits) {
      expect(row.cloudTargetId).not.toBeNull();
      for (const hiddenText of ['beta-env', PROJECT_B, projB.targetId, projB.environmentId, 'alpha-env', PROJECT_A, projA.targetId, projA.environmentId]) {
        expect(JSON.stringify(row.details)).not.toContain(hiddenText);
      }
    }

    // The account that acted is not told about its own take-over.
    expect(JSON.parse(aTakeOverText).recentTakeOver).toBeUndefined();
    await setVisibleProjects(true, true);
    expect((await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json() as Record<string, unknown>).recentTakeOver).toBeUndefined();

    // Another account, which reaches only projB, has nothing left to answer, finds the take-over entry of its
    // project in Activity, and is told about it until it closes the notice.
    await signInAs('second@example.com');
    await setVisibleProjects(false, true);
    const bAfter = await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json();
    expect(bAfter).toMatchObject({
      installId: sharedForeignId, askTakeOver: false, takeOverCandidates: [], conflicts: [], liveInstall: null,
      recentTakeOver: expect.objectContaining({ installId: sharedForeignId, overrodeCopyAnswer: false }),
    });
    const bActivity = await (await activityRoute.GET(linkedRequest(`${BASE}/api/activity`))).text();
    expect(bActivity).toContain('install_take_over');
    for (const hiddenText of ['alpha-env', PROJECT_A, projA.targetId, projA.environmentId]) expect(bActivity).not.toContain(hiddenText);

    // It closes the notice: closed for that account from then on, whichever browser asks.
    const noticeRoute = await import('../apps/web/src/app/api/install/take-over-notice/route');
    const closed = await noticeRoute.POST(linkedRequest(`${BASE}/api/install/take-over-notice`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: (bAfter as { recentTakeOver: { event: string } }).recentTakeOver.event }),
    }));
    expect(closed.status).toBe(200);
    expect((await closed.json() as Record<string, unknown>).recentTakeOver).toBeUndefined();
    expect((await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json() as Record<string, unknown>).recentTakeOver).toBeUndefined();

    // An account that reaches neither projA nor projB sees nothing in Activity and no recentTakeOver notice.
    await signInAs('third@example.com');
    await setVisibleProjects(false, false, true);
    const cAfter = await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json() as Record<string, unknown>;
    expect(cAfter.recentTakeOver).toBeUndefined();
    const cActivity = await (await activityRoute.GET(linkedRequest(`${BASE}/api/activity`))).text();
    expect(cActivity).not.toContain(sharedForeignId);
  });

  test('a take-over whose Environments are all in one project is recorded for that project only', async () => {
    const takeOverRoute = await import('../apps/web/src/app/api/install/take-over/route');
    const activityRoute = await import('../apps/web/src/app/api/activity/route');

    await resetInstallState();
    await setVisibleProjects(true, false);
    const foreignInstallId = randomUUID();
    await pool.query(`UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = $3`,
      [organizationId, foreignInstallId, projA.environmentId]);
    // Another previous install id exists only in the project the account cannot reach.
    const outOfReachInstallId = randomUUID();
    await pool.query(`UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = $3`,
      [organizationId, outOfReachInstallId, projB.environmentId]);

    const response = await takeOverRoute.POST(linkedRequest(`${BASE}/api/install/take-over`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ previousInstallId: foreignInstallId }),
    }));
    expect(response.status).toBe(200);
    // The answer is the summary as this account sees it: nothing of the other id or its Environment.
    const answerText = await response.text();
    expect(JSON.parse(answerText)).toMatchObject({ askTakeOver: false, takeOverCandidates: [], conflicts: [] });
    for (const hiddenText of [outOfReachInstallId, 'beta-env', PROJECT_B, projB.environmentId]) expect(answerText).not.toContain(hiddenText);
    const { rows: [entry] } = await pool.query<{ cloudTargetId: string | null }>(
      `SELECT cloud_target_id::text AS "cloudTargetId" FROM audit_log WHERE action = 'install_take_over' ORDER BY id DESC LIMIT 1`,
    );
    expect(entry.cloudTargetId).toBe(projA.targetId);
    expect(await (await activityRoute.GET(linkedRequest(`${BASE}/api/activity`))).text()).toContain(foreignInstallId);

    // An account that cannot reach that project is not shown it.
    await setVisibleProjects(false, true);
    expect(await (await activityRoute.GET(linkedRequest(`${BASE}/api/activity`))).text()).not.toContain(foreignInstallId);
    // The id that was not taken over is still asked about, of the account that can reach its Environment.
    const installRoute = await import('../apps/web/src/app/api/install/route');
    expect(await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json()).toMatchObject({
      askTakeOver: true, takeOverCandidates: [expect.objectContaining({ installId: outOfReachInstallId, environmentCount: 1 })],
    });
  });

  test('taking over an id that covers hidden Environments asks first even with no recent live evidence, and notifies the other account when a copy answer was ended', async () => {
    const installRoute = await import('../apps/web/src/app/api/install/route');
    const copyAnswerRoute = await import('../apps/web/src/app/api/install/copy-answer/route');
    const takeOverRoute = await import('../apps/web/src/app/api/install/take-over/route');
    const { HIDDEN_ENVIRONMENTS_TAKE_OVER_WARNING } = await import('../packages/db/src/install-identity');

    await resetInstallState();
    const foreign = randomUUID();
    await pool.query(
      `UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = ANY($3::uuid[])`,
      [organizationId, foreign, [projA.environmentId, projB.environmentId]],
    );

    // Account B answers "No, this is a copy" for projB.
    await setVisibleProjects(false, true, false);
    expect((await copyAnswerRoute.POST(linkedRequest(`${BASE}/api/install/copy-answer`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answer: 'copy' }),
    }))).status).toBe(200);

    // Account A reaches only projA. No other install was seen recently, yet both one-click and typed take-over ask first.
    await setVisibleProjects(true, false, false);
    const postTakeOver = (body: unknown) => takeOverRoute.POST(linkedRequest(`${BASE}/api/install/take-over`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));

    const oneClickAsked = await postTakeOver({ all: true, expectedInstallIds: [foreign] });
    expect(oneClickAsked.status).toBe(409);
    const oneClickText = await oneClickAsked.text();
    expect(JSON.parse(oneClickText)).toMatchObject({ code: 'confirmation_required' });
    expect(oneClickText).toContain(HIDDEN_ENVIRONMENTS_TAKE_OVER_WARNING);
    for (const hiddenText of ['beta-env', PROJECT_B, projB.targetId, projB.environmentId]) expect(oneClickText).not.toContain(hiddenText);

    const typedAsked = await postTakeOver({ previousInstallId: foreign });
    expect(typedAsked.status).toBe(409);
    expect(await typedAsked.text()).toContain(HIDDEN_ENVIRONMENTS_TAKE_OVER_WARNING);

    // Confirming proceeds; projB's account sees the recentTakeOver notice flagging overrodeCopyAnswer = true.
    const confirmed = await postTakeOver({ all: true, expectedInstallIds: [foreign], confirmOverrides: ['copied_database'] });
    expect(confirmed.status).toBe(200);
    expect((await confirmed.json() as Record<string, unknown>).recentTakeOver).toBeUndefined();

    await signInAs('second@example.com');
    await setVisibleProjects(false, true, false);
    const bSummary = await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json() as {
      askTakeOver: boolean; recentTakeOver?: { installId: string; overrodeCopyAnswer: boolean };
    };
    expect(bSummary.askTakeOver).toBe(false);
    expect(bSummary.recentTakeOver).toMatchObject({ installId: foreign, overrodeCopyAnswer: true });

    // Account C (reaches neither A nor B) gets no notice.
    await signInAs('third@example.com');
    await setVisibleProjects(false, false, true);
    const cSummary = await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json() as Record<string, unknown>;
    expect(cSummary.recentTakeOver).toBeUndefined();
  });

  test('copy answer and take-over across multiple projects write per-project Activity rows invisible to accounts reaching neither', async () => {
    const copyAnswerRoute = await import('../apps/web/src/app/api/install/copy-answer/route');
    const takeOverRoute = await import('../apps/web/src/app/api/install/take-over/route');
    const auditRoute = await import('../apps/web/src/app/api/audit-log/route');

    await resetInstallState();
    const foreign = randomUUID();
    await pool.query(
      `UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = ANY($3::uuid[])`,
      [organizationId, foreign, [projA.environmentId, projB.environmentId]],
    );

    await setVisibleProjects(true, true, false);
    expect((await copyAnswerRoute.POST(linkedRequest(`${BASE}/api/install/copy-answer`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answer: 'copy' }),
    }))).status).toBe(200);
    expect((await takeOverRoute.POST(linkedRequest(`${BASE}/api/install/take-over`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ all: true }),
    }))).status).toBe(200);

    // Account C (reaches only projC) sees neither the copy answer nor the take-over.
    await setVisibleProjects(false, false, true);
    for (const action of ['install_copy_confirmed', 'install_take_over']) {
      const res = await auditRoute.GET(linkedRequest(`${BASE}/api/audit-log?action=${action}&limit=100`));
      expect(res.status).toBe(200);
      const body = await res.json() as { entries: Array<{ details: Record<string, unknown> }> };
      expect(body.entries.filter(e => JSON.stringify(e.details).includes(foreign)), action).toEqual([]);
    }

    // Account A (reaches only projA) sees only projA's rows, each counting only projA's 1 Environment.
    await setVisibleProjects(true, false, false);
    for (const action of ['install_copy_confirmed', 'install_take_over']) {
      const res = await auditRoute.GET(linkedRequest(`${BASE}/api/audit-log?action=${action}&limit=100`));
      const body = await res.json() as { entries: Array<{ cloudTargetId: string | null; details: Record<string, unknown> }> };
      const matching = body.entries.filter(e => JSON.stringify(e.details).includes(foreign));
      expect(matching, action).toHaveLength(1);
      expect(matching[0].cloudTargetId).toBe(projA.targetId);
      expect(matching[0].details.environmentCount).toBe(1);
    }
  });

  test('ask_again with no reachable candidates returns 409 and adds no Activity row', async () => {
    const copyAnswerRoute = await import('../apps/web/src/app/api/install/copy-answer/route');
    const auditRoute = await import('../apps/web/src/app/api/audit-log/route');

    await resetInstallState();
    const foreign = randomUUID();
    await pool.query(
      `UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = $3`,
      [organizationId, foreign, projB.environmentId],
    );
    await setVisibleProjects(true, false, false);

    const before = ((await (await auditRoute.GET(linkedRequest(`${BASE}/api/audit-log?action=install_copy_answer_cleared&limit=100`))).json()) as {
      entries: unknown[];
    }).entries.length;
    const res = await copyAnswerRoute.POST(linkedRequest(`${BASE}/api/install/copy-answer`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answer: 'ask_again' }),
    }));
    expect(res.status).toBe(409);
    const after = ((await (await auditRoute.GET(linkedRequest(`${BASE}/api/audit-log?action=install_copy_answer_cleared&limit=100`))).json()) as {
      entries: unknown[];
    }).entries.length;
    expect(after).toBe(before);
  });

  test('typed take-over asks first when live evidence exists only on an Environment out of reach', async () => {
    const takeOverRoute = await import('../apps/web/src/app/api/install/take-over/route');
    const { LIVE_INSTALL_ELSEWHERE_WARNING } = await import('../packages/db/src/install-identity');

    await resetInstallState();
    const foreign = randomUUID();
    await pool.query(
      `UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = ANY($3::uuid[])`,
      [organizationId, foreign, [projA.environmentId, projB.environmentId]],
    );
    await pool.query(
      `INSERT INTO environment_install_conflicts (organization_id, environment_id, kind, other_install_id, first_detected_at, last_detected_at, evidence)
       VALUES ($1, $2, 'state_marker', $3, clock_timestamp(), clock_timestamp(), jsonb_build_object('seenRunningAt', clock_timestamp()))`,
      [organizationId, projB.environmentId, foreign],
    );

    await setVisibleProjects(true, false, false);
    const typedRefused = await takeOverRoute.POST(linkedRequest(`${BASE}/api/install/take-over`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ previousInstallId: foreign }),
    }));
    expect(typedRefused.status).toBe(409);
    const refusedText = await typedRefused.text();
    expect(JSON.parse(refusedText)).toMatchObject({ code: 'confirmation_required' });
    expect(refusedText).toContain(LIVE_INSTALL_ELSEWHERE_WARNING);

    const typedConfirmed = await takeOverRoute.POST(linkedRequest(`${BASE}/api/install/take-over`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ previousInstallId: foreign, confirmOverrides: ['copied_database'] }),
    }));
    expect(typedConfirmed.status).toBe(200);
  });

  test('a copy answer recorded before a take-over does not suppress the prompt after a later copy', async () => {
    const installRoute = await import('../apps/web/src/app/api/install/route');
    const copyAnswerRoute = await import('../apps/web/src/app/api/install/copy-answer/route');
    const takeOverRoute = await import('../apps/web/src/app/api/install/take-over/route');

    await resetInstallState();
    const foreign = randomUUID();
    await pool.query(
      `UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = ANY($3::uuid[])`,
      [organizationId, foreign, [projA.environmentId, projB.environmentId, projC.environmentId]],
    );
    await setVisibleProjects(true, true, true);
    expect((await copyAnswerRoute.POST(linkedRequest(`${BASE}/api/install/copy-answer`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answer: 'copy' }),
    }))).status).toBe(200);
    expect((await takeOverRoute.POST(linkedRequest(`${BASE}/api/install/take-over`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ all: true }),
    }))).status).toBe(200);

    // Simulate the database being copied again (even without an install_id_rotated audit row).
    await pool.query(`UPDATE soldeck_install SET
        previous_install_ids = previous_install_ids || jsonb_build_array(jsonb_build_object('installId', install_id::text, 'reason', 'database_copied', 'until', now()::text)),
        install_id = gen_random_uuid(), own_previous_install_ids = '{}' WHERE singleton`);
    const afterSecondCopy = await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json() as {
      askTakeOver: boolean; copyAnswer: unknown;
    };
    expect(afterSecondCopy.askTakeOver).toBe(true);
    expect(afterSecondCopy.copyAnswer).toBeNull();

    // Also verify install_id_rotated clears an earlier copy answer that was never taken over.
    expect((await copyAnswerRoute.POST(linkedRequest(`${BASE}/api/install/copy-answer`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answer: 'copy' }),
    }))).status).toBe(200);
    expect((await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json() as { askTakeOver: boolean }).askTakeOver).toBe(false);
    await pool.query(
      `INSERT INTO audit_log (organization_id, actor, action, outcome, details)
       VALUES ($1, 'soldeck startup', 'install_id_rotated', 'succeeded', $2::jsonb)`,
      [organizationId, JSON.stringify({ installId: randomUUID(), previousInstallId: foreign })],
    );
    expect((await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json() as { askTakeOver: boolean }).askTakeOver).toBe(true);
  });

  test('copy-answer replay handles legacy unscoped rows, per-Environment clear, and distinct install ids', async () => {
    const installRoute = await import('../apps/web/src/app/api/install/route');
    const copyAnswerRoute = await import('../apps/web/src/app/api/install/copy-answer/route');

    await resetInstallState();
    const foreign1 = randomUUID();
    const foreign2 = randomUUID();
    await pool.query(
      `UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = ANY($3::uuid[])`,
      [organizationId, foreign1, [projA.environmentId, projB.environmentId]],
    );

    // Legacy install-wide copy answer (no environmentScope tokens) still counts for both A and B.
    await pool.query(
      `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
       VALUES ($1, NULL, 'legacy@example.com', 'install_copy_confirmed', 'succeeded', $2::jsonb)`,
      [organizationId, JSON.stringify({ installIds: [foreign1], environmentCount: 2 })],
    );
    await setVisibleProjects(true, true, false);
    expect(await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json()).toMatchObject({
      askTakeOver: false, copyAnswer: { actor: 'legacy@example.com' },
    });

    // Clearing for A only ends the legacy answer for A, not for B.
    await setVisibleProjects(true, false, false);
    expect((await copyAnswerRoute.POST(linkedRequest(`${BASE}/api/install/copy-answer`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answer: 'ask_again' }),
    }))).status).toBe(200);
    expect((await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json() as { askTakeOver: boolean }).askTakeOver).toBe(true);
    await setVisibleProjects(false, true, false);
    expect((await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json() as { askTakeOver: boolean }).askTakeOver).toBe(false);

    // A scoped copy answer for (foreign1, projA) does not cover a different install id (foreign2, projA).
    await setVisibleProjects(true, false, false);
    expect((await copyAnswerRoute.POST(linkedRequest(`${BASE}/api/install/copy-answer`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answer: 'copy' }),
    }))).status).toBe(200);
    expect((await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json() as { askTakeOver: boolean }).askTakeOver).toBe(false);
    await pool.query(
      `UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = $3`,
      [organizationId, foreign2, projA.environmentId],
    );
    expect((await (await installRoute.GET(linkedRequest(`${BASE}/api/install`))).json() as { askTakeOver: boolean }).askTakeOver).toBe(true);
  });
});
