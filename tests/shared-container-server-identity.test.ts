// The server check before a backup goes through another folder's database container (docs/multiple-installs.md):
// the identity read through DATABASE_URL, with the `pg` driver and connection string Soldeck uses, against a real
// throw-away database. The read inside the container runs the same SQL with psql (tests/shared-container-backup.test.ts
// checks that command); here the SQL itself is shown to work on the real server and to tell servers and databases apart.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { parseServerIdentity } from '../scripts/soldeck/backup-commands';
import { readServerIdentityViaUrl } from '../scripts/soldeck/backup-run';
import { createTestDatabase, type TestDatabase } from './test-database';

const rootDir = process.cwd();
let database: TestDatabase;
let other: TestDatabase;

beforeEach(async () => {
  database = await createTestDatabase();
  other = await createTestDatabase();
});
afterEach(async () => {
  await database.drop();
  await other.drop();
});

describe('the server identity read through DATABASE_URL', () => {
  test('one line of system identifier and start time; the same for every database of one server', async () => {
    const first = await readServerIdentityViaUrl(database.url, rootDir);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(parseServerIdentity(first.identity)).toBe(first.identity);
    // Read again, and through another database of the same server: the same answer, so a match does not depend on timing.
    expect(await readServerIdentityViaUrl(database.url, rootDir)).toEqual(first);
    expect(await readServerIdentityViaUrl(other.url, rootDir)).toEqual(first);
  });

  test('a database that is not there, or a wrong password, is no identity, and the password is never said', async () => {
    const missing = new URL(database.url);
    missing.pathname = `/${database.name}_not_there`;
    const answer = await readServerIdentityViaUrl(missing.toString(), rootDir);
    expect(answer).toMatchObject({ ok: false, reason: expect.stringContaining('does not exist') });
    const wrong = new URL(database.url);
    wrong.password = 'wrong-password-for-this-test-31c9';
    const refused = await readServerIdentityViaUrl(wrong.toString(), rootDir);
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).not.toContain('wrong-password-for-this-test-31c9');
  });
});
