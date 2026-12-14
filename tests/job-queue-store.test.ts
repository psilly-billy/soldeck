import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  countWaitingJobs, currentJobState, findEveryJob, jobStillRunsCondition, listWaitingJobs, liveJobCondition, newestJobJoin,
  PG_BOSS_COLUMNS_USED, PG_BOSS_JOB_STATES_USED, PG_BOSS_VERSION_CHECKED, putBackJobs,
} from '../packages/db/src/job-queue-store';
import { createHarness } from './harness';

/**
 * pg-boss's tables are its private storage, and a pg-boss upgrade may change them. Soldeck reaches
 * them only through packages/db/src/job-queue-store.ts, which names the pg-boss version it was
 * checked against and every table and column it uses. So an upgrade fails here, not at a user's:
 * - no other source file mentions pg-boss's schema, and no other file asks pg-boss's findJobs directly
 *   (it answers one page only; findEveryJob asks for every page);
 * - the locked pg-boss version is the one the module was checked against;
 * - every table, column and job state the module uses exists in a real pg-boss schema, and each of
 *   its statements runs there.
 * Tests may still read pg-boss's tables to set up or check a scenario; this is about what ships.
 */

const thisFile = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(thisFile), '..');
const STORE = 'packages/db/src/job-queue-store.ts';
const SOURCE_FOLDERS = ['packages/', 'apps/', 'scripts/'];
const SKIPPED = new Set(['node_modules', '.next', 'dist', 'coverage']);
const CODE_FILE = /\.(?:[cm]?[jt]sx?|sql|ps1|sh)$/i;

/**
 * Lines that name a pg-boss table (`pgboss.job`, also quoted as `"pgboss"."job"`) or pg-boss's schema as a
 * text of its own (`'pgboss'`, from which a statement could be put together).
 */
export function pgBossMentions(text: string): number[] {
  return text.split(/\r?\n/).flatMap((line, index) => (/\bpgboss"?\s*\.\s*"?[a-z_]|['"`]pgboss['"`]/i.test(line) ? [index + 1] : []));
}

/** The source files git knows (tracked, or new and not ignored), relative and with forward slashes. */
function sourceFiles(): string[] {
  const listed = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' });
  expect(listed.status).toBe(0);
  return listed.stdout.split('\0').filter(Boolean)
    .filter(file => SOURCE_FOLDERS.some(folder => file.startsWith(folder)))
    .filter(file => !file.split('/').some(part => SKIPPED.has(part)))
    .filter(file => CODE_FILE.test(file))
    // A file another test or worker removed after git listed it.
    .filter(file => existsSync(path.join(root, file)));
}

function textOf(file: string): string {
  try {
    return readFileSync(path.join(root, file), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

describe('pg-boss tables are reached only through job-queue-store.ts', () => {
  it('finds a mention of a pg-boss table, and leaves pg-boss names that are not tables alone', () => {
    expect(pgBossMentions('const a = 1;\nawait db.query(`SELECT 1 FROM pgboss.job`);')).toEqual([2]);
    expect(pgBossMentions("UPDATE pgboss.queue SET\n'x'::pgboss.job_state")).toEqual([1, 2]);
    expect(pgBossMentions('SELECT 1 FROM "pgboss"."job"\nconst schema = \'pgboss\';\nawait db.query(`SELECT 1 FROM ${schema}.job`);')).toEqual([1, 2]);
    expect(pgBossMentions("left(j.name, 10) <> '__pgboss__'\nimport type { PgBoss } from 'pg-boss';")).toEqual([]);
  });

  it('no source file outside job-queue-store.ts asks findJobs directly: it answers one page only', () => {
    const offenders = sourceFiles().filter(file => file !== STORE)
      .flatMap(file => textOf(file).split(/\r?\n/).flatMap((line, index) => (/\.findJobs\s*[(<]/.test(line) ? [`${file}:${index + 1}`] : [])));
    expect(offenders).toEqual([]);
  });

  it('findEveryJob asks page after page, and starts again when the job a page ended with was removed meanwhile', async () => {
    const stored = Array.from({ length: 5 }, (_, index) => ({ id: `job-${index}`, state: 'completed' }));
    let removedOnce = false;
    const asked: Array<string | undefined> = [];
    const boss = {
      async findJobs(_name: string, options: { limit: number; after?: string }) {
        asked.push(options.after);
        if (options.after === 'job-1' && !removedOnce) {
          removedOnce = true;
          throw new Error('findJobs: after names a row that no longer exists');
        }
        const start = options.after ? stored.findIndex(job => job.id === options.after) + 1 : 0;
        return stored.slice(start, start + options.limit);
      },
    } as unknown as Parameters<typeof findEveryJob>[0];
    expect((await findEveryJob(boss, 'queue', { workId: 'w' }, undefined, 2)).map(job => job.id)).toEqual(stored.map(job => job.id));
    expect(asked).toEqual([undefined, 'job-1', undefined, 'job-1', 'job-3']);
  });

  it('no source file outside job-queue-store.ts mentions a pg-boss table', () => {
    const files = sourceFiles();
    expect(files).toContain(STORE);
    const offenders = files.filter(file => file !== STORE)
      .flatMap(file => pgBossMentions(textOf(file)).map(line => `${file}:${line}`));
    expect(offenders).toEqual([]);
  });

  it('the locked and installed pg-boss version is the one job-queue-store.ts was checked against', () => {
    const lock = readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8');
    const locked = [...new Set([...lock.matchAll(/^ {2}'?pg-boss@(\d+\.\d+\.\d+[^(:'\s]*)/gm)].map(match => match[1]))];
    expect(locked).toEqual([PG_BOSS_VERSION_CHECKED]);
    const manifest = JSON.parse(readFileSync(path.join(root, 'packages/db/package.json'), 'utf8')) as { dependencies: Record<string, string> };
    expect(manifest.dependencies['pg-boss']).toBe(PG_BOSS_VERSION_CHECKED);
    const installed = JSON.parse(readFileSync(path.join(root, 'packages/db/node_modules/pg-boss/package.json'), 'utf8')) as { version: string };
    expect(installed.version).toBe(PG_BOSS_VERSION_CHECKED);
  });

  it('every column job-queue-store.ts names with a table alias is in its list of columns used', () => {
    const text = textOf(STORE);
    const aliases: Record<string, keyof typeof PG_BOSS_COLUMNS_USED> = { j: 'job', q: 'queue', s: 'schedule' };
    const named = [...text.matchAll(/\b([jqs])\.([a-z_]+)\b/g)].map(([, alias, column]) => `${aliases[alias!]}.${column}`);
    expect(named.length).toBeGreaterThan(10);
    const listed = new Set(Object.entries(PG_BOSS_COLUMNS_USED).flatMap(([table, columns]) => columns.map(column => `${table}.${column}`)));
    expect([...new Set(named)].filter(column => !listed.has(column))).toEqual([]);
  });
});

describe('job-queue-store.ts against a real pg-boss schema', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  beforeAll(async () => { harness = await createHarness(); }, 30_000);
  afterAll(async () => { await harness?.close(); }, 30_000);

  it('every table, column and job state it uses exists', async () => {
    const { rows } = await harness.pool.query<{ table: string; column: string }>(`SELECT table_name AS table, column_name AS column
      FROM information_schema.columns WHERE table_schema = 'pgboss'`);
    const present = new Set(rows.map(row => `${row.table}.${row.column}`));
    const missing = Object.entries(PG_BOSS_COLUMNS_USED)
      .flatMap(([table, columns]) => columns.map(column => `${table}.${column}`))
      .filter(column => !present.has(column));
    expect(missing).toEqual([]);
    const { rows: states } = await harness.pool.query<{ state: string }>(`SELECT e.enumlabel AS state
      FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'pgboss' AND t.typname = 'job_state'`);
    expect(states.map(row => row.state)).toEqual(expect.arrayContaining([...PG_BOSS_JOB_STATES_USED]));
  });

  it('every column of pg-boss its statements name, with an alias or without, is in its list of columns used', async () => {
    const { rows } = await harness.pool.query<{ column: string }>(`SELECT DISTINCT column_name AS column
      FROM information_schema.columns WHERE table_schema = 'pgboss' AND table_name IN ('job', 'queue', 'schedule')`);
    const columns = new Set(rows.map(row => row.column));
    // The SQL is in the module's template literals (their `${}` parts are code, left out); words there that
    // are columns of pg-boss's tables.
    const sql = [...textOf(STORE).matchAll(/`([^`]*)`/g)].map(match => match[1]!.replace(/\$\{[^}]*\}/g, ' ')).join('\n');
    const named = new Set([...sql.matchAll(/\b[a-z_]+\b/g)].map(match => match[0]).filter(word => columns.has(word)));
    expect(named.size).toBeGreaterThan(10);
    const listed = new Set(Object.values(PG_BOSS_COLUMNS_USED).flat());
    expect([...named].filter(column => !listed.has(column as never))).toEqual([]);
  });

  it('each of its statements runs and finds the job it is about', async () => {
    const queue = 'job-queue-store-check';
    await harness.boss.createQueue(queue);
    const workId = '6f1f8c39-27c6-4d5c-8d1c-0c3a3b7f4f11';
    const jobId = await harness.boss.send(queue, { workId, step: 'one' });
    expect(jobId).toBeTruthy();
    const work = `(SELECT $2::text AS id, false AS stopped) w`;
    const match = { workId: 'w.id' };
    const { rows: [found] } = await harness.pool.query<{ live: boolean; runs: boolean; step: string | null }>(`SELECT
        ${liveJobCondition('$1', match)} AS live, ${jobStillRunsCondition('$1', match, 'w.stopped')} AS runs,
        newest.data->>'step' AS step
      FROM ${work} ${newestJobJoin('$1', match, 'newest')}`, [queue, workId]);
    expect(found).toEqual({ live: true, runs: true, step: 'one' });
    expect(await currentJobState(harness.pool, queue, 'workId', workId)).toBe('created');
    expect(await countWaitingJobs(harness.pool)).toBeGreaterThanOrEqual(1);
    expect((await listWaitingJobs(harness.pool)).map(job => job.id)).toContain(jobId);

    const [taken] = await harness.boss.fetch(queue);
    expect(taken?.id).toBe(jobId);
    expect(await currentJobState(harness.pool, queue, 'workId', workId)).toBe('active');
    await putBackJobs(harness.pool, queue, [jobId!], 60);
    const { rows: [back] } = await harness.pool.query<{ state: string; waits: boolean }>(
      `SELECT state, start_after > now() AS waits FROM pgboss.job WHERE id = $1`, [jobId]);
    expect(back).toEqual({ state: 'created', waits: true });

    // A job that was already on a later attempt goes back as waiting for a retry, with the same attempt count.
    await harness.pool.query(`UPDATE pgboss.job SET start_after = now() WHERE id = $1`, [jobId]);
    const [again] = await harness.boss.fetch(queue);
    expect(again?.id).toBe(jobId);
    await harness.pool.query(`UPDATE pgboss.job SET retry_count = retry_count + 1 WHERE id = $1`, [jobId]);
    const { rows: [before] } = await harness.pool.query<{ retries: number }>(`SELECT retry_count AS retries FROM pgboss.job WHERE id = $1`, [jobId]);
    await putBackJobs(harness.pool, queue, [jobId!], 60);
    const { rows: [retry] } = await harness.pool.query<{ state: string; retries: number; started: boolean }>(
      `SELECT state, retry_count AS retries, started_on IS NOT NULL AS started FROM pgboss.job WHERE id = $1`, [jobId]);
    expect(retry).toEqual({ state: 'retry', retries: before!.retries - 1, started: true });

    // findEveryJob through the real findJobs, across pages and inside a transaction.
    for (let index = 0; index < 4; index++) await harness.boss.send(queue, { workId, step: `more-${index}` });
    const client = await harness.pool.connect();
    try {
      await client.query('BEGIN');
      expect(await findEveryJob(harness.boss, queue, { workId }, client, 2)).toHaveLength(5);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    await harness.boss.deleteQueue(queue);
  });
});
