import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  ACTIVE_WORK_QUERIES, SIGNAL_REPEAT_MS, firstStopDecision, isRepeatSignal, readActiveWork, readActiveWorkViaUrl, waitingLine,
  type ActiveWorkClient,
} from '../scripts/soldeck/stop-warning';

const rootDir = join(__dirname, '..');

/** A client whose answers come from `answer`, by the table each query reads. */
function fakeClient(answer: (table: string) => number | Error, connect: Error | null = null) {
  const calls = { ended: 0 };
  const client: ActiveWorkClient = {
    connect: async () => { if (connect) throw connect; },
    query: async <R>(sql: string) => {
      const table = /FROM (\w+)/.exec(sql)![1]!;
      const result = answer(table);
      if (result instanceof Error) throw result;
      return { rows: [{ n: result }] as R[] };
    },
    end: async () => { calls.ended += 1; },
  };
  return { client, calls };
}

describe('the first Ctrl-C while a change in Google Cloud runs', () => {
  test('asks only for running work a worker holds right now, and for deployments still under way', () => {
    for (const { sql } of ACTIVE_WORK_QUERIES.filter(q => !q.sql.includes('FROM deployments'))) {
      expect(sql).toMatch(/worker_lease_expires_at > clock_timestamp\(\)/);
    }
    const query = (table: string) => ACTIVE_WORK_QUERIES.find(q => q.sql.includes(`FROM ${table}`))!.sql;
    expect(query('structural_changes')).toContain("status IN ('applying', 'recovery_required')");
    expect(query('structural_changes')).not.toContain('planning');
    // The teardown worker also holds its lease while it reconciles a teardown that needs recovery.
    expect(query('environment_teardowns')).toContain("status IN ('destroying', 'recovery_required')");
    // Deployments hold no lease: the statuses of one under way (migration 006), not finished, from the last day.
    expect(query('deployments')).toContain("status IN ('building', 'migrating', 'rolling_out') AND completed_at IS NULL");
    expect(query('deployments')).toContain("interval '1 day'");
  });

  test('one Ctrl-C that arrives twice (pnpm forwards it, the terminal sends it) counts once', () => {
    expect(isRepeatSignal(1_000, undefined)).toBe(false);
    expect(isRepeatSignal(1_010, 1_000)).toBe(true);
    expect(isRepeatSignal(1_000 + SIGNAL_REPEAT_MS - 1, 1_000)).toBe(true);
    expect(isRepeatSignal(1_000 + SIGNAL_REPEAT_MS, 1_000)).toBe(false);
    expect(isRepeatSignal(5_000, 1_000)).toBe(false);
    // A clock that went back is not a repeat.
    expect(isRepeatSignal(900, 1_000)).toBe(false);
  });

  test('pnpm start asks every stop signal whether it is a new press before acting on it', () => {
    const start = readFileSync(join(rootDir, 'scripts/soldeck/start.ts'), 'utf8').replace(/\r\n/g, '\n');
    expect(start).toMatch(/function onCtrlC\(\) \{\n {2}if \(!newPress\(\)\) return;/);
    expect(start).toMatch(/process\.on\(signal, \(\) => \{\n {4}if \(newPress\(\)\) stopAll\('signal'\);/);
    expect(start).toContain("console.log('Checking for running changes...');");
  });

  test('names the running work, and closes the connection', async () => {
    const { client, calls } = fakeClient(table => table === 'structural_changes' || table === 'environment_teardowns' ? 1 : 0);
    expect(await readActiveWork(client)).toEqual({ ok: true, labels: ['applying a change to an Environment', 'tearing down an Environment'] });
    expect(calls.ended).toBe(1);
  });

  test('a table it cannot read is skipped when another shows running work', async () => {
    const { client } = fakeClient(table => table === 'project_creations' ? new Error('relation does not exist') : table === 'operations' ? 2 : 0);
    expect(await readActiveWork(client)).toEqual({ ok: true, labels: ['running an operation'] });
  });

  test('cannot tell when a table could not be read and nothing was found, or the database is not there', async () => {
    const partly = fakeClient(table => table === 'operations' ? new Error('permission denied for table operations') : 0);
    expect(await readActiveWork(partly.client)).toEqual({ ok: false, reason: 'permission denied for table operations' });
    const down = fakeClient(() => 0, new Error('connect ECONNREFUSED 127.0.0.1:5432\nmore'));
    expect(await readActiveWork(down.client)).toEqual({ ok: false, reason: 'connect ECONNREFUSED 127.0.0.1:5432' });
    expect(down.calls.ended).toBe(1);
  });

  test('never says the password', async () => {
    const { client } = fakeClient(() => 0, new Error('password authentication failed: s3cret'));
    expect(await readActiveWork(client, text => text.replaceAll('s3cret', '***'))).toEqual({ ok: false, reason: 'password authentication failed: ***' });
  });

  test('a database that is not there answers "could not tell", in time', async () => {
    const started = Date.now();
    const work = await readActiveWorkViaUrl('postgres://soldeck:pw@127.0.0.1:1/soldeck', rootDir, 4_000);
    expect(work.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(4_500);
  });

  test('nothing running: stops as before, with nothing to say', () => {
    expect(firstStopDecision({ ok: true, labels: [] }, false)).toEqual({ action: 'stop', lines: [] });
    expect(firstStopDecision({ ok: true, labels: [] }, true)).toEqual({ action: 'stop', lines: [] });
  });

  test('macOS/Linux: warns and waits for the change; Ctrl-C again stops now', () => {
    const decision = firstStopDecision({ ok: true, labels: ['applying a change to an Environment', 'changing a database'] }, false);
    expect(decision.action).toBe('wait');
    expect(decision.lines).toEqual([
      'Warning: Soldeck is in the middle of a change in Google Cloud (applying a change to an Environment and changing a database).',
      'Stopping now could leave that change half-done, and it would then need recovery in Soldeck.',
      'Soldeck keeps running and stops by itself as soon as the change is done. Press Ctrl-C again to stop now anyway.',
    ]);
  });

  test('Windows: an apply was told already, so it warns and stops without forcing it', () => {
    const decision = firstStopDecision({ ok: true, labels: ['applying a change to an Environment'] }, true);
    expect(decision.action).toBe('stop-patiently');
    expect(decision.lines).toEqual([
      'Warning: Soldeck is in the middle of a change in Google Cloud (applying a change to an Environment).',
      'On Windows, Ctrl-C reaches that work directly, so it is stopping now.',
      'Soldeck waits, without forcing anything, for it to stop at a safe point. It may still need recovery in Soldeck afterwards.',
      'Press Ctrl-C again to stop at once. That makes it more likely the change is left half-done and needs recovery.',
    ]);
  });

  test('Windows: a teardown stops at once and carries on at the next start; nothing is waited for', () => {
    const decision = firstStopDecision({ ok: true, labels: ['tearing down an Environment'] }, true);
    expect(decision.action).toBe('stop');
    expect(decision.lines).toEqual([
      'Warning: Soldeck is in the middle of a change in Google Cloud (tearing down an Environment).',
      'On Windows, Ctrl-C reaches that work directly, so it is stopping now.',
      'The teardown stops at once and carries on the next time you start Soldeck.',
    ]);
    const both = firstStopDecision({ ok: true, labels: ['applying a change to an Environment', 'tearing down an Environment'] }, true);
    expect(both.action).toBe('stop-patiently');
    expect(both.lines).toContain('Soldeck waits, without forcing anything, for the rest (applying a change to an Environment) to stop at a safe point. It may still need recovery in Soldeck afterwards.');
  });

  test('while macOS/Linux wait, the progress line names the change, or says the database cannot be reached', () => {
    expect(waitingLine({ ok: true, labels: ['deploying a Service or Job'] }))
      .toBe('Still waiting for the change in Google Cloud to be done (deploying a Service or Job). Press Ctrl-C to stop now anyway.');
    expect(waitingLine({ ok: false, reason: 'connect ECONNREFUSED 127.0.0.1:5432' }))
      .toBe('Still waiting, but Soldeck cannot reach its database to see whether the change is done (connect ECONNREFUSED 127.0.0.1:5432). Press Ctrl-C to stop now anyway.');
  });

  test('a look that failed stops as before, with a general warning', () => {
    for (const windows of [false, true]) {
      const decision = firstStopDecision({ ok: false, reason: 'the database did not answer in time' }, windows);
      expect(decision.action).toBe('stop');
      expect(decision.lines).toEqual([
        'Soldeck could not check whether it is changing something in Google Cloud right now (the database did not answer in time).',
        'If it is, stopping may leave that change half-done, and it would then need recovery in Soldeck.',
      ]);
    }
  });

  test('pnpm start sends Ctrl-C through the check, and other stop signals straight to stopping', () => {
    const start = readFileSync(join(rootDir, 'scripts/soldeck/start.ts'), 'utf8');
    expect(start).toContain("process.on('SIGINT', onCtrlC);");
    expect(start).toMatch(/for \(const signal of \['SIGTERM', 'SIGHUP', 'SIGBREAK'\] as const\)/);
  });
});
