import { inject, expect, test } from 'vitest';
import { heartbeatErrorReason, heartbeatFailureLog, startHeartbeat } from '../apps/worker/src/heartbeat';
import { createDatabase, databaseReachabilityLog, isDatabaseUnreachable, migrate } from '../packages/db/src/index';
import { createTestDatabase } from './test-database';
import { WAIT_TIME_MS } from './wait-time';

const URL_WITH_PASSWORD = 'postgres://soldeck:Sup3r-Secret-Value@127.0.0.1:5439/soldeck';

test('the reason is printed, at most once a minute while it keeps failing, and recovery is one line', () => {
  let clock = 1_000_000;
  const lines: string[] = [];
  const log = heartbeatFailureLog({ connectionString: URL_WITH_PASSWORD, log: line => lines.push(line), now: () => clock });
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5439'), { code: 'ECONNREFUSED' });

  log.failed(refused);
  expect(lines).toEqual(['Worker heartbeat could not be updated: connect ECONNREFUSED 127.0.0.1:5439']);
  for (let i = 0; i < 3; i++) {
    clock += 15_000;
    log.failed(refused);
  }
  expect(lines).toHaveLength(1);
  clock += 15_000;
  log.failed(refused);
  expect(lines).toHaveLength(2);
  expect(lines[1]).toBe('Worker heartbeat could not be updated: connect ECONNREFUSED 127.0.0.1:5439 (failing for 60 s, 5 attempts)');

  clock += 15_000;
  log.succeeded();
  expect(lines[2]).toBe('Worker heartbeat is updated again (it failed 5 times over 75 s).');
  log.succeeded();
  expect(lines).toHaveLength(3);

  // A new failure after a recovery is printed at once.
  clock += 1_000;
  log.failed(new Error('Connection terminated due to connection timeout'));
  expect(lines[3]).toBe('Worker heartbeat could not be updated: Connection terminated due to connection timeout');
});

test('the reason never carries the connection string or its password', () => {
  const reasons = [
    heartbeatErrorReason(new Error(`could not connect with ${URL_WITH_PASSWORD}: refused`), URL_WITH_PASSWORD),
    heartbeatErrorReason(new Error('bad url postgresql://a:other-pass@db.internal:5432/x'), URL_WITH_PASSWORD),
    heartbeatErrorReason(new Error('the server said Sup3r-Secret-Value is wrong'), URL_WITH_PASSWORD),
    heartbeatErrorReason(new Error('password authentication failed for user "soldeck"\nsecond line'), URL_WITH_PASSWORD),
  ];
  for (const reason of reasons) {
    expect(reason).not.toContain('Sup3r-Secret-Value');
    expect(reason).not.toContain('other-pass');
    expect(reason).not.toMatch(/postgres(ql)?:\/\//);
  }
  expect(reasons[0]).toBe('could not connect with [connection string]: refused');
  expect(reasons[3]).toBe('password authentication failed for user "soldeck"');
  expect(heartbeatErrorReason(Object.assign(new Error(''), { code: 'ETIMEDOUT' }), URL_WITH_PASSWORD)).toBe('ETIMEDOUT');
  expect(heartbeatErrorReason('plain text', URL_WITH_PASSWORD)).toBe('plain text');
});

test('a running heartbeat says why it fails, once, and says when it works again', async () => {
  const database = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
  const admin = createDatabase(database.url);
  // No copy of the template (none was made, or another run took it away): migrate here, as the harness does.
  if (!database.migrated) await migrate(admin);
  const lines: string[] = [];
  let stop: (() => Promise<void>) | null = null;
  try {
    stop = await startHeartbeat(database.url, false, { intervalMs: 25, log: line => lines.push(line) });
    await admin.query('ALTER TABLE worker_heartbeats RENAME TO worker_heartbeats_away');
    await expect.poll(() => lines.length, { timeout: WAIT_TIME_MS }).toBeGreaterThan(0);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Worker heartbeat could not be updated: .*worker_heartbeats.* does not exist/);
    expect(lines[0]).not.toContain(database.url);
    await admin.query('ALTER TABLE worker_heartbeats_away RENAME TO worker_heartbeats');
    await expect.poll(() => lines.length, { timeout: WAIT_TIME_MS }).toBe(2);
    expect(lines[1]).toMatch(/^Worker heartbeat is updated again \(it failed \d+ times? over \d+ s\)\.$/);
  } finally {
    await stop?.();
    await admin.end();
    await database.drop();
  }
});

test('a database that cannot be reached is one line when it goes and one when it is back, not a line per failed query', () => {
  let clock = 1_000_000;
  const lines: string[] = [];
  const log = databaseReachabilityLog(line => lines.push(line), () => clock);
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5439'), { code: 'ECONNREFUSED' });
  log.reached();
  expect(lines).toEqual([]);
  for (let i = 0; i < 50; i++) log.error(refused, 'Cloud Target verification queue error');
  log.error(new Error('Connection terminated unexpectedly'), 'PostgreSQL connection error');
  expect(lines).toEqual(["Soldeck's database cannot be reached. Queued work waits until it is back. Check that Docker is running; "
    + 'if the database does not come back, stop Soldeck (Ctrl-C) and run pnpm start again: it starts the database container.']);
  expect(lines[0]).not.toContain('5439');
  clock += 42_000;
  log.reached();
  log.reached();
  expect(lines.slice(1)).toEqual(["Soldeck's database can be reached again (it could not be reached for 42 s)."]);
  // Other errors are printed as before.
  log.error(Object.assign(new Error('relation "x" does not exist'), { code: '42P01' }), 'Cloud Target verification queue error');
  expect(lines.at(-1)).toBe('Cloud Target verification queue error');
  expect([57, 'admin', null].map(isDatabaseUnreachable)).toEqual([false, false, false]);
  expect(isDatabaseUnreachable(Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }))).toBe(true);
});
