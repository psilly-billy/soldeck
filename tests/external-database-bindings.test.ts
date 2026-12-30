import { expect, test, vi } from 'vitest';
import type { PoolClient } from 'pg';
import { buildOpenTofuVariables, computeDesiredRuntimeSqlBindings } from '../apps/worker/src/opentofu-variables';
import { parseExternalDatabaseIds, type OpenTofuEnvironment, type PlannedResource } from '../packages/core/src/managed-resources';
import { parseJobSpec, secretEnvVarName } from '../packages/core/src/managed-extras';
import { resolveExternalDatabaseIdentities } from '../packages/db/src/external-database-bindings';

const id = 'e367b975-f1dc-459f-862b-c2a78c32973f';
const identity = { id, projectId: 'project', region: 'us-central1', instanceName: 'external' };

test.each([[null], ['a'], [[3]], [[id.toUpperCase()]], [[id, id]], [{ id }]])('rejects invalid external database IDs %j', input => {
  expect(() => parseExternalDatabaseIds(input)).toThrow('distinct external database UUIDs');
});

test('authorizes every requested ID in the same connected Cloud Target', async () => {
  const query = vi.fn().mockResolvedValueOnce({ rows: [identity] }).mockResolvedValueOnce({ rows: [] });
  const client = { query } as unknown as PoolClient;
  await expect(resolveExternalDatabaseIdentities(client, 'org', 'env', [id, id])).resolves.toEqual([identity]);
  expect(query).toHaveBeenCalledWith(expect.stringContaining('ct.disconnected_at IS NULL'),
    ['org', 'env', [id], '^(POSTGRES_(1[3-8])|MYSQL_(5_7|8_0(_[0-9]+)?|8_4))$']);
  await expect(resolveExternalDatabaseIdentities(client, 'org', 'env', [id])).rejects.toThrow('unavailable');
});

test('builds public socket config and scoped runtime IAM for the bound job', () => {
  const environment: OpenTofuEnvironment = {
    organizationId: 'org', environmentId: 'env', projectId: 'project', changeId: 'change',
    resourceId: 'job', region: 'us-central1',
    externalDatabaseBindings: [{
      ...identity, iamAuthEnabled: true, connectionMode: 'cloudsql_socket',
      connectionName: 'project:us-central1:external',
    }],
  };
  const spec = parseJobSpec({ name: 'job', cpuPreset: '1', memoryPreset: '512Mi', externalDatabaseIds: [id] });
  const resources: PlannedResource[] = [{ id: 'job', resourceType: 'job', spec }];
  const roles = computeDesiredRuntimeSqlBindings(environment, resources);
  expect(roles.map(binding => binding.role)).toEqual(['roles/cloudsql.client', 'roles/cloudsql.instanceUser']);
  const job = buildOpenTofuVariables(environment, resources).jobs.job as {
    external_database_json: string; cloud_sql_instances: string[]; external_private_tcp: boolean;
  };
  expect(job.cloud_sql_instances).toEqual(['project:us-central1:external']);
  expect(job.external_private_tcp).toBe(false);
  expect(JSON.parse(job.external_database_json)).toEqual({
    [id]: { connectionName: 'project:us-central1:external', connectionMode: 'cloudsql_socket',
      socketPath: '/cloudsql/project:us-central1:external', port: 5432,
      iamUsername: expect.stringMatching(/^sdw-[0-9a-f]{26}@project\.iam$/) },
  });
  expect(secretEnvVarName('soldeck-external-databases')).toBe('SOLDECK_SECRET_SOLDECK_EXTERNAL_DATABASES');
});
