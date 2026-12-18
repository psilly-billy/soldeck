/**
 * A store's own check of hidden projects (docs/adr/0006) and the spellings of an id.
 *
 * PostgreSQL reads an id in capitals, in braces, or with some of its hyphens left out as the same
 * row. A store hands the id it was given to PostgreSQL as it is, so its own check has to read every
 * one of those spellings too: else a hidden row asked for as `{...}` would be found and shown,
 * while the same id in its usual spelling is refused. tests/scope-store-walk.test.ts tries every
 * store with ids in their usual spelling; this tries the other spellings on the check itself and on
 * two stores that hand the id to PostgreSQL unchanged. It also hands the check ids that are not text.
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { seedProject, type SeededProject } from './scope-fixtures';
import { createTestDatabase, type TestDatabase } from './test-database';

let database: TestDatabase;
let pool: Pool;
let boss: unknown;
let stop: () => Promise<void>;
let organizationId: string;
let visible: SeededProject;
let hidden: SeededProject;
let restricted: ActorContext;

beforeAll(async () => {
  database = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
  vi.stubEnv('DATABASE_URL', database.url);
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const { getRuntime } = await import('../apps/web/src/runtime');
  const runtime = await getRuntime();
  pool = runtime.pool;
  boss = runtime.boss;
  stop = async () => {
    await runtime.boss.stop({ close: true }).catch(() => {});
    await pool.end().catch(() => {});
  };
  organizationId = (await import('../packages/db/src/index')).DEFAULT_ORGANIZATION_ID;
  visible = await seedProject(pool, runtime.boss, organizationId, 'example-spell-seen-0001', 'Seen');
  hidden = await seedProject(pool, runtime.boss, organizationId, 'example-spell-veiled-0001', 'Veiled');
  restricted = { actor: 'you@example.com', googleEmail: 'you@example.com', organizationId, hiddenCloudTargetIds: [hidden.rows.cloud_targets!] };
}, 120_000);

afterAll(async () => {
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
});

/** The spellings of one id that PostgreSQL reads as the same row. */
function spellings(id: string): string[] {
  const bare = id.replaceAll('-', '');
  return [
    id.toUpperCase(),
    `{${id}}`,
    bare,
    `{${bare.toUpperCase()}}`,
    bare.replace(/(.{4})/g, '$1-').replace(/-$/, ''),
  ];
}

async function ending(call: () => Promise<unknown>): Promise<string> {
  try {
    return `returned ${JSON.stringify(await call())}`;
  } catch (error) {
    return `threw ${(error as Error).constructor.name} ${(error as Error).message}`;
  }
}

describe('a store answers a hidden row in every spelling of its id like an id that names nothing', () => {
  test('PostgreSQL reads every spelling tried here as the same row', async () => {
    for (const spelling of spellings(hidden.rows.external_resources!)) {
      const { rows } = await pool.query<{ id: string }>('SELECT id FROM external_resources WHERE id = $1', [spelling]);
      expect(rows.map(row => row.id), spelling).toEqual([hidden.rows.external_resources]);
    }
  });

  test('the check itself finds the hidden row in every spelling, and nothing else', async () => {
    const { isHiddenFrom } = await import('../packages/db/src/project-reach');
    for (const table of ['cloud_targets', 'environments', 'external_resources', 'operations', 'deployments']) {
      for (const spelling of spellings(hidden.rows[table]!)) expect(await isHiddenFrom(pool, restricted, spelling), `${table} ${spelling}`).toBe(true);
      for (const spelling of spellings(visible.rows[table]!)) expect(await isHiddenFrom(pool, restricted, spelling), `${table} ${spelling}`).toBe(false);
    }
    for (const notAnId of ['', 'not-an-id', `${hidden.rows.cloud_targets} `, `{${hidden.rows.cloud_targets}`, `${hidden.rows.cloud_targets}0`]) {
      expect(await isHiddenFrom(pool, restricted, notAnId), notAnId).toBe(false);
    }
    // Nobody signed in (the worker): nothing is hidden.
    expect(await isHiddenFrom(pool, organizationId, `{${hidden.rows.cloud_targets}}`)).toBe(false);
  });

  test('an id that is not text is refused like an id that names nothing, whatever it names', async () => {
    // JSON cannot carry these, but code inside the process can. PostgreSQL reads a 16-byte Buffer and
    // an object with `toPostgres` as the id of the row they name, and the check cannot tell which row
    // that is; so for an account with hidden projects such an id is refused.
    const { isHiddenFrom } = await import('../packages/db/src/project-reach');
    const { externalResources } = await import('../packages/db/src/external-resources');
    const store = externalResources(pool, boss as never, restricted);
    const forNothing = await ending(() => store.getById(randomUUID()));
    for (const id of [hidden.rows.external_resources!, visible.rows.external_resources!]) {
      const notText: Array<[string, unknown]> = [
        ['a Buffer of 16 bytes', Buffer.from(id.replaceAll('-', ''), 'hex')],
        ['an object with toPostgres', { toPostgres: () => id }],
        ['a String object', new String(id)],
        ['an array', [id]],
        ['a number', 1],
      ];
      for (const [label, value] of notText) {
        expect(await isHiddenFrom(pool, restricted, value as string), label).toBe(true);
        expect(await ending(() => store.getById(value as string)), label).toBe(forNothing);
      }
    }
    // Nobody signed in (the worker), or an account that reaches every project: nothing is hidden.
    const buffer = Buffer.from(hidden.rows.external_resources!.replaceAll('-', ''), 'hex');
    expect(await isHiddenFrom(pool, organizationId, buffer as never)).toBe(false);
    expect(await isHiddenFrom(pool, { organizationId, hiddenCloudTargetIds: [] }, buffer as never)).toBe(false);
  });

  test('External Resources: getById', async () => {
    const { externalResources } = await import('../packages/db/src/external-resources');
    const store = externalResources(pool, boss as never, restricted);
    for (const spelling of [...spellings(hidden.rows.external_resources!), hidden.rows.external_resources!]) {
      const forNothing = await ending(() => store.getById(spellings(randomUUID())[1]!));
      expect(await ending(() => store.getById(spelling)), spelling).toBe(forNothing);
    }
    // The control: a row of the project the account reaches is found in the same spellings.
    expect(await ending(() => store.getById(`{${visible.rows.external_resources}}`))).toMatch(/^returned /);
  });

  test('Drift review: readSchedule', async () => {
    const { driftReview } = await import('../packages/db/src/drift-review');
    const store = driftReview(pool, restricted);
    const forNothing = await ending(() => store.readSchedule(randomUUID().toUpperCase()));
    for (const spelling of spellings(hidden.rows.cloud_targets!)) {
      expect(await ending(() => store.readSchedule(spelling)), spelling).toBe(forNothing);
    }
    expect(await ending(() => store.readSchedule(visible.rows.cloud_targets!.toUpperCase()))).toMatch(/^returned /);
  });
});
