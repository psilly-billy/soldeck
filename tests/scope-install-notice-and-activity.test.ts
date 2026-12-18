/**
 * Install answers and take-overs across accounts that reach different projects: what each account
 * is told (the take-over notice, per account and kept on the server) and what each reads in
 * Activity (docs/adr/0006). Each "account" here is an actor with its own email and its own set of
 * hidden projects, calling the same functions the API routes call.
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, test, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { linkedRequest } from './access-cookie';
import { createTestDatabase, type TestDatabase } from './test-database';

const BASE = 'http://127.0.0.1:3999';

let database: TestDatabase;
let pool: Pool;
let stop: () => Promise<void>;
let organizationId: string;

interface Seeded { targetId: string; environmentId: string }
/** Three projects, sorted by their id: take-over entries are written in this order, `high` last. */
let low: Seeded;
let mid: Seeded;
let high: Seeded;
let all: Seeded[];

type Db = typeof import('../packages/db/src/install-identity');
let db: Db;
let explorer: typeof import('../packages/db/src/audit-log').auditLogExplorer;

/** An account that reaches exactly `reaches`. */
function account(email: string, reaches: Seeded[]): ActorContext {
  const hiddenCloudTargetIds = all.filter(project => !reaches.includes(project)).map(project => project.targetId);
  return { actor: email, googleEmail: email, organizationId, ...(hiddenCloudTargetIds.length ? { hiddenCloudTargetIds } : {}) };
}

const summaryFor = (actor: ActorContext) =>
  db.installIdentitySummary(pool, organizationId, actor.hiddenCloudTargetIds ?? [], actor.actor);

/** Every Environment back to this install, and the given ones to `installId` (a previous install). */
async function environmentsOf(installId: string, projects: Seeded[]) {
  await pool.query('DELETE FROM environment_install_conflicts');
  await pool.query(
    `UPDATE environments SET install_id = (SELECT install_id FROM soldeck_install WHERE singleton) WHERE organization_id = $1`,
    [organizationId],
  );
  await pool.query(
    `UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = ANY($3::uuid[])`,
    [organizationId, installId, projects.map(project => project.environmentId)],
  );
}

async function rowsOf(action: string, installId: string) {
  const { rows } = await pool.query<{ id: string; cloudTargetId: string | null; actor: string; details: Record<string, unknown> }>(
    `SELECT id::text, cloud_target_id::text AS "cloudTargetId", actor, details FROM audit_log
     WHERE organization_id = $1 AND action = $2 AND details->'installIds' ? $3 ORDER BY id`,
    [organizationId, action, installId],
  );
  return rows;
}

/** What an account reads in Activity's source for one action, limited to entries about `installId`. */
async function entriesFor(actor: ActorContext, action: string, installId: string, filter: Record<string, unknown> = {}) {
  const page = await explorer(pool, organizationId, actor.hiddenCloudTargetIds ?? []).query({ action, limit: 100, ...filter });
  return page.entries.filter(entry => JSON.stringify(entry.details).includes(installId));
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
  const index = await import('../packages/db/src/index');
  organizationId = index.DEFAULT_ORGANIZATION_ID;
  db = await import('../packages/db/src/install-identity');
  explorer = (await import('../packages/db/src/audit-log')).auditLogExplorer;
  const seeded: Seeded[] = [];
  for (const name of ['one', 'two', 'three']) {
    const target = await index.cloudTargets(pool, runtime.boss, organizationId).register({
      projectId: `example-notice-${name}-0001`, displayName: `Notice ${name}`, defaultRegion: 'europe-west1',
    });
    const environment = await index.applications(pool, organizationId).createProjectEnvironment(target.id, {
      name: `${name}-env`, protectionTier: 'standard',
    });
    seeded.push({ targetId: target.id, environmentId: environment.id });
  }
  [low, mid, high] = seeded.sort((a, b) => a.targetId.localeCompare(b.targetId));
  all = [low, mid, high];
});

afterAll(async () => {
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
});

/**
 * Alice reaches only `low` and takes over an id that also covers `mid` and `high`. Before that,
 * Bob, who reaches only `mid`, answered "No, this is a copy" there. Entries are written `low`,
 * `mid`, `high`, so the newest one (`high`) had no answer to end.
 */
async function takeOverAcrossThree() {
  const taken = randomUUID();
  await environmentsOf(taken, all);
  await db.answerInstallCopy(pool, account('bob@example.com', [mid]), { answer: 'copy' });
  await db.takeOverInstall(pool, account('alice@example.com', [low]), { all: true, confirmOverrides: ['copied_database'] });
  return taken;
}

describe('the take-over notice', () => {
  let taken: string;
  beforeEach(async () => {
    taken = await takeOverAcrossThree();
  });

  test('is read over every project entry of the take-over the account may see, not the newest one only', async () => {
    const both = await summaryFor(account('carol@example.com', [mid, high]));
    expect(both.recentTakeOver).toMatchObject({ actor: 'alice@example.com', installId: taken, overrodeCopyAnswer: true });
    expect(typeof both.recentTakeOver!.event).toBe('string');

    // An account that reaches only the project where nothing was answered is not told an answer was ended.
    expect((await summaryFor(account('dave@example.com', [high]))).recentTakeOver).toMatchObject({ overrodeCopyAnswer: false });
    expect((await summaryFor(account('bob@example.com', [mid]))).recentTakeOver).toMatchObject({ overrodeCopyAnswer: true });
  });

  test('stays for its account when something else is taken over later, in a project it cannot even see; a later take-over of the same project speaks for that project instead', async () => {
    const bob = account('bob@example.com', [mid]);
    expect((await summaryFor(bob)).recentTakeOver).toMatchObject({ actor: 'alice@example.com', installId: taken });

    // Carol takes over another id, whose only Environment is in a project Bob cannot see.
    const unrelated = randomUUID();
    await pool.query('UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = $3', [organizationId, unrelated, high.environmentId]);
    await db.takeOverInstall(pool, account('carol@example.com', [high]), { all: true, confirmOverrides: ['copied_database'] });
    const newest = await rowsOf('install_take_over', unrelated);
    expect(newest.map(row => row.cloudTargetId)).toEqual([high.targetId]);

    // Bob has not seen his notice yet, and nothing about his project changed: it is still there.
    expect((await summaryFor(bob)).recentTakeOver).toMatchObject({ actor: 'alice@example.com', installId: taken, overrodeCopyAnswer: true });
    // Closing it still closes exactly that one.
    const event = (await summaryFor(bob)).recentTakeOver!.event;
    expect((await db.closeTakeOverNotice(pool, bob, { event })).recentTakeOver ?? null).toBeNull();

    // Dave reaches `low` and `mid`, and has his own notice of Alice's take-over (about `mid`).
    const dave = account('dave@example.com', [low, mid]);
    expect((await summaryFor(dave)).recentTakeOver).toMatchObject({ actor: 'alice@example.com' });
    // The Environment of `mid` is taken over again, by an account that reaches it: that newer
    // take-over is what is true of `mid` now, and it was not out of anyone's reach.
    const again = randomUUID();
    await pool.query('UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = $3', [organizationId, again, mid.environmentId]);
    await db.takeOverInstall(pool, account('erin@example.com', [mid]), { all: true, confirmOverrides: ['copied_database'] });
    expect((await summaryFor(dave)).recentTakeOver ?? null).toBeNull();
  });

  test('is never read from an entry that names no project', async () => {
    // Such an entry covers Environments it does not name, so nobody can be told it is about their project.
    await pool.query(
      `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
       VALUES ($1, NULL, 'erin@example.com', 'install_take_over', 'succeeded', $2::jsonb)`,
      [organizationId, JSON.stringify({
        installId: taken, installIds: [taken], installEvent: randomUUID(), environmentCount: 3,
        coveredWhileHiddenFromActor: true, overrodeCopyAnswer: true,
      })],
    );
    for (const reaches of [[low], [mid], [mid, high]]) {
      expect((await summaryFor(account('frank@example.com', reaches))).recentTakeOver ?? null, String(reaches.length)).toBeNull();
    }
  });

  test('is shown to nobody it is not about: the account that acted, an account that reaches none of the covered-while-hidden projects, a script', async () => {
    // Alice did it herself, also once she reaches every project.
    expect((await summaryFor(account('alice@example.com', [low]))).recentTakeOver).toBeUndefined();
    expect((await summaryFor(account('Alice@Example.com', all))).recentTakeOver).toBeUndefined();
    // `low` was not hidden from Alice, so its entry is no notice for somebody who reaches only `low`.
    expect((await summaryFor(account('erin@example.com', [low]))).recentTakeOver).toBeUndefined();
    // No account: no notice (the worker, `pnpm doctor`).
    expect((await db.installIdentitySummary(pool, organizationId)).recentTakeOver).toBeUndefined();
  });

  test('is closed per account on the server, recorded in Activity, and stays closed for that account only', async () => {
    const carol = account('carol@example.com', [mid, high]);
    const dave = account('dave@example.com', [high]);
    const notice = (await summaryFor(carol)).recentTakeOver!;

    // A request that names another event closes nothing.
    expect((await db.closeTakeOverNotice(pool, carol, { event: randomUUID() })).recentTakeOver).toMatchObject({ event: notice.event });
    await expect(db.closeTakeOverNotice(pool, carol, {})).rejects.toMatchObject({ status: 400 });

    expect((await db.closeTakeOverNotice(pool, carol, { event: notice.event })).recentTakeOver).toBeUndefined();
    // Read again, as any other browser of the same account would: still closed.
    expect((await summaryFor(carol)).recentTakeOver).toBeUndefined();
    expect((await summaryFor(account('CAROL@example.com', [mid, high]))).recentTakeOver).toBeUndefined();
    // Another account's notice is its own.
    expect((await summaryFor(dave)).recentTakeOver).toMatchObject({ event: notice.event });

    // Closing is recorded once, on a project Carol reaches, and is not shown to an account that reaches neither.
    const { rows: closed } = await pool.query<{ cloudTargetId: string; actor: string; details: Record<string, unknown> }>(
      `SELECT cloud_target_id::text AS "cloudTargetId", actor, details FROM audit_log
       WHERE organization_id = $1 AND action = $2 AND details->>'installEvent' = $3`,
      [organizationId, db.INSTALL_TAKE_OVER_NOTICE_CLOSED_ACTION, notice.event],
    );
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ actor: 'carol@example.com' });
    expect([mid.targetId, high.targetId]).toContain(closed[0]!.cloudTargetId);
    expect(JSON.stringify(closed[0]!.details)).not.toContain(taken);
    const seenByErin = await explorer(pool, organizationId, [mid.targetId, high.targetId])
      .query({ action: db.INSTALL_TAKE_OVER_NOTICE_CLOSED_ACTION, limit: 100 });
    expect(seenByErin.entries.filter(entry => (entry.details as { installEvent?: string }).installEvent === notice.event)).toEqual([]);

    // Closing twice writes nothing more.
    await db.closeTakeOverNotice(pool, carol, { event: notice.event });
    const { rows: [{ n }] } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_log WHERE action = $1 AND details->>'installEvent' = $2`,
      [db.INSTALL_TAKE_OVER_NOTICE_CLOSED_ACTION, notice.event],
    );
    expect(n).toBe(1);
  });

  test('waits while the take-over question is open for the account', async () => {
    const carol = account('carol@example.com', [mid, high]);
    expect((await summaryFor(carol)).recentTakeOver).toBeDefined();
    // Another previous install's Environment appears in a project Carol reaches: the question comes first.
    await pool.query(`UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = $3`,
      [organizationId, randomUUID(), mid.environmentId]);
    const asked = await summaryFor(carol);
    expect(asked.askTakeOver).toBe(true);
    expect(asked.recentTakeOver).toBeUndefined();
  });

  test('ends when the taken id is no longer this install\'s, and when the install gets a new id', async () => {
    const carol = account('carol@example.com', [mid, high]);
    expect((await summaryFor(carol)).recentTakeOver).toMatchObject({ installId: taken });

    // The install moves on to an id that does not include the taken one.
    const { rows: [before] } = await pool.query<{ installId: string; own: string[] }>(
      `SELECT install_id::text AS "installId", own_previous_install_ids::text[] AS own FROM soldeck_install WHERE singleton`);
    const elsewhere = randomUUID();
    await pool.query(`UPDATE soldeck_install SET install_id = $1::uuid, own_previous_install_ids = '{}' WHERE singleton`, [elsewhere]);
    await pool.query(`UPDATE environments SET install_id = $2 WHERE organization_id = $1`, [organizationId, elsewhere]);
    expect((await summaryFor(carol)).recentTakeOver).toBeUndefined();
    await pool.query(`UPDATE soldeck_install SET install_id = $1::uuid, own_previous_install_ids = $2::uuid[] WHERE singleton`,
      [before!.installId, before!.own]);
    await pool.query(`UPDATE environments SET install_id = $2 WHERE organization_id = $1`, [organizationId, before!.installId]);
    expect((await summaryFor(carol)).recentTakeOver).toMatchObject({ installId: taken });

    // The database is copied again: the install gets a new id, and what came before is history.
    await pool.query(
      `INSERT INTO audit_log (organization_id, actor, action, outcome, details)
       VALUES ($1, 'soldeck startup', 'install_id_rotated', 'succeeded', $2::jsonb)`,
      [organizationId, JSON.stringify({ installId: before!.installId, previousInstallId: randomUUID() })],
    );
    expect((await summaryFor(carol)).recentTakeOver).toBeUndefined();
  });

  test('the route closes the notice of the signed-in account and refuses a request without the event', async () => {
    const route = await import('../apps/web/src/app/api/install/take-over-notice/route');
    const post = (body: unknown) => route.POST(linkedRequest(`${BASE}/api/install/take-over-notice`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));
    expect((await post({})).status).toBe(400);
    const closed = await post({ event: randomUUID() });
    expect(closed.status).toBe(200);
    expect(await closed.json()).toMatchObject({ askTakeOver: false });
  });
});

describe('what a take-over and an answer write per project', () => {
  test('each project entry of a take-over says when another install was seen in that project, and only there', async () => {
    const taken = randomUUID();
    await environmentsOf(taken, all);
    // Another install was seen at work in `low` only.
    await pool.query(
      `INSERT INTO environment_install_conflicts (organization_id, environment_id, kind, other_install_id, first_detected_at, last_detected_at, evidence)
       VALUES ($1, $2, 'state_marker', $3, clock_timestamp(), clock_timestamp(), jsonb_build_object('seenRunningAt', clock_timestamp()))`,
      [organizationId, low.environmentId, taken],
    );
    // Zoe reaches `low` and `mid`; `high` is hidden from her.
    await db.takeOverInstall(pool, account('zoe@example.com', [low, mid]), { all: true, confirmOverrides: ['copied_database'] });

    const seen = new Map((await rowsOf('install_take_over', taken)).map(row => [row.cloudTargetId, row.details.anotherInstallSeenAt]));
    expect(seen.size).toBe(3);
    expect(typeof seen.get(low.targetId)).toBe('string');
    // A project Zoe reaches where nothing was seen: an account that reaches only it reads no time.
    expect(seen.get(mid.targetId)).toBeNull();
    // A project hidden from Zoe never carries what was seen in a project she reaches.
    expect(seen.get(high.targetId)).toBeNull();

    // Read in Activity: one entry for an account that reaches `low` and `mid`, with the time seen in
    // `low`; an account that reaches only `mid` reads its own project's entry, with no time.
    const [forZoe] = await entriesFor(account('zoe@example.com', [low, mid]), 'install_take_over', taken);
    expect(forZoe!.details).toMatchObject({ projectCount: 2, environmentCount: 2, anotherInstallSeenAt: seen.get(low.targetId) });
    const [forMid] = await entriesFor(account('bob@example.com', [mid]), 'install_take_over', taken);
    expect(forMid).toMatchObject({ cloudTargetId: mid.targetId });
    expect(forMid!.details).toMatchObject({ environmentCount: 1, anotherInstallSeenAt: null });
  });

  test('"ask again" writes an entry only for a project where an answer was recorded', async () => {
    const copied = randomUUID();
    await environmentsOf(copied, [low, mid]);
    // Only `mid` has an answer: Bob reaches nothing else.
    await db.answerInstallCopy(pool, account('bob@example.com', [mid]), { answer: 'copy' });
    await db.answerInstallCopy(pool, account('zoe@example.com', [low, mid]), { answer: 'ask_again' });
    const cleared = await rowsOf('install_copy_answer_cleared', copied);
    expect(cleared.map(row => row.cloudTargetId)).toEqual([mid.targetId]);
  });
});

describe('install entries in Activity', () => {
  test('an entry written without a project (by an earlier version) is shown only to an account that reaches every project', async () => {
    const earlier = randomUUID();
    const ids: string[] = [];
    for (const action of ['install_copy_confirmed', 'install_copy_answer_cleared', 'install_take_over']) {
      const { rows: [row] } = await pool.query<{ id: string }>(
        `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
         VALUES ($1, NULL, 'other@example.com', $2, 'succeeded', $3::jsonb) RETURNING id::text`,
        [organizationId, action, JSON.stringify({ installId: earlier, installIds: [earlier], environmentCount: 2 })],
      );
      ids.push(row!.id);
    }
    const restricted = account('erin@example.com', [high]);
    const everything = account('owner@example.com', all);
    for (const [index, action] of ['install_copy_confirmed', 'install_copy_answer_cleared', 'install_take_over'].entries()) {
      expect(await entriesFor(restricted, action, earlier), action).toEqual([]);
      await expect(explorer(pool, organizationId, restricted.hiddenCloudTargetIds).getAuditEntry(ids[index]!), action)
        .rejects.toMatchObject({ message: 'Not found.' });
      expect(await entriesFor(everything, action, earlier), action).toHaveLength(1);
      await expect(explorer(pool, organizationId).getAuditEntry(ids[index]!)).resolves.toMatchObject({ action });
    }
    // Nothing of them in the whole unfiltered list either.
    const whole = await explorer(pool, organizationId, restricted.hiddenCloudTargetIds).query({ limit: 100 });
    expect(JSON.stringify(whole.entries)).not.toContain(earlier);
    // Nor in the list of every entry the store of connected projects gives: it leaves out what Activity leaves out.
    const { cloudTargets } = await import('../packages/db/src/index');
    const everyEntry = (actor: ActorContext) => cloudTargets(pool, null as never, actor).auditLog();
    expect(JSON.stringify(await everyEntry(restricted))).not.toContain(earlier);
    expect((await everyEntry(restricted)).length).toBeGreaterThan(0);
    expect((await everyEntry(everything)).filter(entry => ids.includes(String(entry.id)))).toHaveLength(3);
    // The rule is about these entries only: a new install id, which names no project, is still listed.
    const rotated = randomUUID();
    await pool.query(
      `INSERT INTO audit_log (organization_id, actor, action, outcome, details)
       VALUES ($1, 'soldeck startup', 'install_id_rotated', 'succeeded', $2::jsonb)`,
      [organizationId, JSON.stringify({ installId: rotated })],
    );
    const afterRotation = await explorer(pool, organizationId, restricted.hiddenCloudTargetIds).query({ action: 'install_id_rotated', limit: 100 });
    expect(JSON.stringify(afterRotation.entries)).toContain(rotated);
  });

  test('one click that covers several projects reads as one entry, counting only what the account reaches', async () => {
    const copied = randomUUID();
    await environmentsOf(copied, all);
    await db.answerInstallCopy(pool, account('owner@example.com', all), { answer: 'copy' });
    expect(await rowsOf('install_copy_confirmed', copied)).toHaveLength(3);

    const forOwner = await entriesFor(account('owner@example.com', all), 'install_copy_confirmed', copied);
    expect(forOwner).toHaveLength(1);
    expect(forOwner[0]).toMatchObject({ cloudTargetId: null, cloudTargetProjectId: null });
    expect(forOwner[0]!.details).toMatchObject({ environmentCount: 3, projectCount: 3, installIds: [copied] });

    const forTwo = await entriesFor(account('zoe@example.com', [low, mid]), 'install_copy_confirmed', copied);
    expect(forTwo).toHaveLength(1);
    expect(forTwo[0]!.details).toMatchObject({ environmentCount: 2, projectCount: 2 });

    const forOne = await entriesFor(account('erin@example.com', [high]), 'install_copy_confirmed', copied);
    expect(forOne).toHaveLength(1);
    expect(forOne[0]).toMatchObject({ cloudTargetId: high.targetId });
    expect(forOne[0]!.details).toMatchObject({ environmentCount: 1 });
    expect(forOne[0]!.details).not.toHaveProperty('projectCount');

    // Narrowed to one project, the entry is that project's own.
    const narrowed = await entriesFor(account('owner@example.com', all), 'install_copy_confirmed', copied, { cloudTargetId: mid.targetId });
    expect(narrowed).toHaveLength(1);
    expect(narrowed[0]).toMatchObject({ cloudTargetId: mid.targetId });
    expect(narrowed[0]!.details).toMatchObject({ environmentCount: 1 });

    // The unfiltered list has it once as well, and paging does not bring the others back.
    const firstPage = await explorer(pool, organizationId).query({ actions: ['install_copy_confirmed'], limit: 1 });
    const rest = firstPage.nextCursor
      ? await explorer(pool, organizationId).query({ actions: ['install_copy_confirmed'], limit: 100, cursor: firstPage.nextCursor })
      : { entries: [] };
    expect([...firstPage.entries, ...rest.entries].filter(entry => JSON.stringify(entry.details).includes(copied))).toHaveLength(1);
  });

  /** The entries of one click, written by hand as an earlier version did: each with its own time. */
  async function clickWrittenBefore(action: string, perProject: Array<{ project: Seeded; details: Record<string, unknown> }>) {
    const installEvent = randomUUID();
    const marker = randomUUID();
    const ids: string[] = [];
    for (const [index, { project, details }] of perProject.entries()) {
      const { rows: [row] } = await pool.query<{ id: string }>(
        `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details, occurred_at)
         VALUES ($1, $2, 'alice@example.com', $3, 'succeeded', $4::jsonb, $5::timestamptz) RETURNING id::text`,
        [organizationId, project.targetId, action, JSON.stringify({ installIds: [marker], installEvent, environmentCount: 1, ...details }),
          `2020-01-01T00:00:0${index + 1}Z`],
      );
      ids.push(row!.id);
    }
    return { marker, ids };
  }

  test('the entries of one click carry one time, so a list narrowed to a time has the click or does not', async () => {
    const copied = randomUUID();
    await environmentsOf(copied, all);
    await db.answerInstallCopy(pool, account('owner@example.com', all), { answer: 'copy' });
    await db.takeOverInstall(pool, account('owner@example.com', all), { all: true, confirmOverrides: ['copied_database'] });
    const { rows } = await pool.query<{ action: string; entries: number; times: number }>(
      `SELECT action, count(*)::int AS entries, count(DISTINCT occurred_at)::int AS times FROM audit_log
       WHERE organization_id = $1 AND action = ANY('{install_copy_confirmed,install_take_over}'::text[]) AND details->'installIds' ? $2
       GROUP BY action ORDER BY action`, [organizationId, copied]);
    expect(rows).toEqual([
      { action: 'install_copy_confirmed', entries: 3, times: 1 },
      { action: 'install_take_over', entries: 3, times: 1 },
    ]);
  });

  test('a click written before its entries shared one time is still one entry when the list ends between them', async () => {
    const { marker } = await clickWrittenBefore('install_copy_confirmed', [low, mid, high].map(project => ({ project, details: {} })));
    const owner = account('owner@example.com', all);
    // The list ends after the second entry and before the third: the click was dropped whole.
    const between = await entriesFor(owner, 'install_copy_confirmed', marker, { to: '2020-01-01T00:00:02.500Z' });
    expect(between).toHaveLength(1);
    expect(between[0]!.details).toMatchObject({ projectCount: 3, environmentCount: 3 });
    // A list that ends before the first entry has none of it, and one that starts after the last has none either.
    expect(await entriesFor(owner, 'install_copy_confirmed', marker, { to: '2020-01-01T00:00:00.500Z' })).toHaveLength(0);
    expect(await entriesFor(owner, 'install_copy_confirmed', marker, { from: '2020-01-01T00:00:03.500Z', to: '2020-01-01T00:00:09Z' })).toHaveLength(0);
    // And one that starts between them has it once too.
    expect(await entriesFor(owner, 'install_copy_confirmed', marker, { from: '2020-01-01T00:00:01.500Z', to: '2020-01-01T00:00:09Z' })).toHaveLength(1);
  });

  test('the one entry says what is true of all its projects, whichever was written last', async () => {
    // The first project was out of reach of the account that acted; the last one written was not.
    const { marker } = await clickWrittenBefore('install_take_over', [
      { project: low, details: { coveredWhileHiddenFromActor: true, environmentScope: ['token-of-low'] } },
      { project: mid, details: { environmentScope: ['token-of-mid'] } },
      { project: high, details: { environmentScope: ['token-of-high'] } },
    ]);
    const [forAll] = await entriesFor(account('owner@example.com', all), 'install_take_over', marker);
    expect(forAll!.details).toMatchObject({
      projectCount: 3, coveredWhileHiddenFromActor: true, environmentScope: ['token-of-high', 'token-of-low', 'token-of-mid'],
    });
    // An account that reaches only the two that were in reach is told about those two.
    const [forTwo] = await entriesFor(account('zoe@example.com', [mid, high]), 'install_take_over', marker);
    expect(forTwo!.details).toMatchObject({ projectCount: 2, environmentScope: ['token-of-high', 'token-of-mid'] });
    expect(forTwo!.details).not.toHaveProperty('coveredWhileHiddenFromActor');
    // The same when the project that was out of reach is the one written last.
    const reversed = await clickWrittenBefore('install_take_over', [
      { project: mid, details: {} },
      { project: high, details: { coveredWhileHiddenFromActor: true } },
    ]);
    const [flagged] = await entriesFor(account('owner@example.com', all), 'install_take_over', reversed.marker);
    expect(flagged!.details).toMatchObject({ projectCount: 2, coveredWhileHiddenFromActor: true });
  });

  test('an entry of a click opens as the list shows it: the whole click the account may see, from any of its entries', async () => {
    const { marker, ids } = await clickWrittenBefore('install_copy_confirmed', [low, mid, high].map(project => ({ project, details: {} })));
    const owner = account('owner@example.com', all);
    const [listed] = await entriesFor(owner, 'install_copy_confirmed', marker);
    const ownerExplorer = explorer(pool, organizationId, owner.hiddenCloudTargetIds ?? []);
    for (const id of ids) {
      const opened = await ownerExplorer.getAuditEntry(id);
      expect(opened).toMatchObject({ cloudTargetId: null, cloudTargetName: null, cloudTargetProjectId: null });
      expect(opened.details).toEqual(listed!.details);
    }
    // An account that reaches one of the projects opens that project's entry, and no other.
    const erin = account('erin@example.com', [high]);
    const erinExplorer = explorer(pool, organizationId, erin.hiddenCloudTargetIds ?? []);
    const own = await erinExplorer.getAuditEntry(ids[2]!);
    expect(own).toMatchObject({ cloudTargetId: high.targetId });
    expect(own.details).toMatchObject({ environmentCount: 1 });
    expect(own.details).not.toHaveProperty('projectCount');
    await expect(erinExplorer.getAuditEntry(ids[0]!)).rejects.toThrow('Not found.');
    // An account that reaches two opens either as the two together.
    const zoe = account('zoe@example.com', [low, mid]);
    const zoeExplorer = explorer(pool, organizationId, zoe.hiddenCloudTargetIds ?? []);
    expect((await zoeExplorer.getAuditEntry(ids[0]!)).details).toMatchObject({ projectCount: 2, environmentCount: 2 });
    expect((await zoeExplorer.getAuditEntry(ids[1]!)).details).toMatchObject({ projectCount: 2, environmentCount: 2 });
  });
});
