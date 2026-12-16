import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  expandBlueprint, googleRefusesBucketName, InvalidManagedResource, parseBucketSpec, secretEnvVarName, secretNameProblem,
} from '../packages/core/src';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src';
import { managedExtras } from '../packages/db/src/managed-extras';
import { createHarness } from './harness';

// Names Google Cloud or Soldeck would refuse later, refused before anything is planned.

test('a bucket added by hand may not start with "goog" or contain "google", as for a blueprint', () => {
  for (const name of ['goog-data', 'googl', 'my-google-files', 'shop-g00gle', 'shop-googl3-x']) {
    expect(googleRefusesBucketName(name)).toBe(true);
    expect(() => parseBucketSpec({ name, storageClass: 'STANDARD', boundWorkloads: [] }))
      .toThrow(new InvalidManagedResource('Google Cloud does not accept bucket names that start with "goog" or contain "google". Choose another name.'));
  }
  for (const name of ['shop-data', 'go-data', 'gogle-x']) {
    expect(parseBucketSpec({ name, storageClass: 'STANDARD', boundWorkloads: [] }).name).toBe(name);
  }
});

test('a new secret may not be injected under a name Cloud Run or Soldeck sets, the rule for plain variables', () => {
  for (const name of ['port', 'k-config', 'k-service', 'cloud-run-task-index', 'x-google-key', 'soldeck-token', 'soldeck-secret-port']) {
    expect(secretNameProblem(name)).toBe(`A secret named ${name} would be injected as ${name.replace(/-/g, '_').toUpperCase()}, `
      + 'a name Cloud Run or Soldeck sets. Choose another name.');
  }
  for (const name of ['db-password', 'kx-config', 'port-key', 'config']) expect(secretNameProblem(name)).toBeNull();
  // The variable an existing secret is injected under does not change.
  expect(secretEnvVarName('port')).toBe('SOLDECK_SECRET_PORT');
  expect(secretEnvVarName('k-config')).toBe('K_CONFIG');
});

test('a blueprint prefix that would give its secret a reserved variable name is refused', () => {
  for (const stackPrefix of ['k', 'x-google', 'cloud-run', 'soldeck']) {
    expect(() => expandBlueprint('web-app-postgres', { stackPrefix }, randomUUID())).toThrow(/Choose another stack prefix/);
  }
  expect(expandBlueprint('web-app-postgres', { stackPrefix: 'kx' }, randomUUID()).map(resource => resource.spec.name))
    .toEqual(['kx-web', 'kx-db', 'kx-config', 'kx-database-url']);
  // A blueprint without a secret has no such limit.
  expect(() => expandBlueprint('static-site-spa', { stackPrefix: 'k' }, randomUUID())).not.toThrow();
  // Nor one whose every secret is filled by its database setup: those reach the app only under their chosen variable.
  expect(expandBlueprint('n8n-automation', { stackPrefix: 'k' }, randomUUID()).map(resource => resource.spec.name))
    .toEqual(['k-n8n', 'k-db', 'k-encryption-key', 'k-db-password']);
});

test('the store refuses a new secret with a reserved variable name, and keeps serving an existing one', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const target = await targets.register({ projectId: 'reserved-names-test', displayName: 'Test', defaultRegion: 'us-central1' });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Test app' });
    const env = await apps.createEnvironment(app.id, { name: 'dev', cloudTargetId: target.id, protectionTier: 'standard' });
    const extras = managedExtras(pool, boss, { actor: 'Admin', organizationId });

    await expect(extras.upsertSecret(env.id, { name: 'k-config', boundWorkloads: [] }))
      .rejects.toThrow(/would be injected as K_CONFIG/);
    await expect(extras.upsertSecret(env.id, { name: 'x-google-key', boundWorkloads: [] }))
      .rejects.toThrow(/would be injected as X_GOOGLE_KEY/);
    expect((await pool.query("SELECT 1 FROM managed_resources WHERE resource_type = 'secret'")).rowCount).toBe(0);

    // One stored before the rule existed keeps its name: editing it is not refused for it.
    await pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
      VALUES ($1, $2, 'secret', 'k-legacy', $3, 'failed')`, [organizationId, env.id, { name: 'k-legacy', boundWorkloads: [], hasValue: false }]);
    await expect(extras.upsertSecret(env.id, { name: 'k-legacy', boundWorkloads: [] })).resolves.toMatchObject({ change: expect.anything() });
  } finally {
    await close();
  }
});
