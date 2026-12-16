import { describe, expect, it } from 'vitest';
import { DatabaseAdminProviderError, type DatabaseTarget } from '../packages/core/src/database-admin';
import { FakeDatabaseAdminAdapter } from '../packages/gcp/src/fakes/gcp-database-admin';

// What Cloud SQL answered in a real project for the duplicates a retried Blueprint setup can send:
// - databases.insert of a database that exists: HTTP 400 "invalid", "failed to create database n8n.
//   Detail: pq: database "n8n" already exists (42P04)", at once, no operation;
// - users.insert of a built-in user that exists: HTTP 200, an operation CREATE_USER that ends DONE with
//   no error, and the user's password is replaced (the app then failed with "password authentication
//   failed" until it got the new password).
const target = { organizationId: 'org', id: 'db', name: 'main', projectId: 'project', region: 'europe-west1' } as DatabaseTarget;

describe('the Cloud SQL fake answers duplicates as Cloud SQL does', () => {
  it('refuses a logical database that exists at once', async () => {
    const fake = new FakeDatabaseAdminAdapter();
    await fake.createDatabase(target, 'n8n');
    await expect(fake.submitMutation(target, { kind: 'create_database', name: 'n8n' })).rejects.toBeInstanceOf(DatabaseAdminProviderError);
  });

  it('accepts a built-in user that exists, without an error, as a new password', async () => {
    const fake = new FakeDatabaseAdminAdapter();
    await fake.createUser(target, { name: 'n8n', type: 'BUILT_IN' });
    const handle = await fake.submitMutation(target, { kind: 'create_user', user: { name: 'n8n', type: 'BUILT_IN' }, password: 'x'.repeat(43) });
    await expect(fake.getCloudSqlOperation(handle)).resolves.toMatchObject({ status: 'DONE', errors: [] });
    expect((await fake.listUsers(target)).filter(user => user.name === 'n8n')).toHaveLength(1);
  });
});
