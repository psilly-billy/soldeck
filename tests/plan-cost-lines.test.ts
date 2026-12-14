import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import type { PlannedResource } from '../packages/core/src/managed-resources';

const environment = { organizationId: 'org', environmentId: 'env', projectId: 'project', region: 'europe-west1' };
const spec = {
  name: 'orders', postgresVersion: 'POSTGRES_16', tierPreset: 'micro' as const, storageGb: 10, privateNetworking: true as const,
  boundWorkloads: [], diskAutoresize: true, diskAutoresizeLimitGb: 0,
};

it('the change preview of the real runner names the cost before and after, and a database growing without a limit', async () => {
  const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.plan-cost-test-'));
  try {
    // OpenTofu's own output for an in-place update of the instance (plan -json, then show -json).
    const plan = [
      { type: 'planned_change', change: { action: 'update', resource: { resource_key: 'db', resource_type: 'google_sql_database_instance', resource_name: 'databases' } } },
      { type: 'change_summary', changes: { add: 0, change: 1, remove: 0 } },
    ].map(event => JSON.stringify(event)).join('\n');
    const adapter = new GcpOpenTofuStructuralAdapter({
      stateBucket: 'soldeck-state',
      workDirectory: join(root, 'runs'),
      artifactStore: new InMemoryStructuralArtifactStore(),
      accessToken: async () => 'token',
      execute: async (args, { cwd }) => {
        if (args[0] === 'init') {
          await writeFile(join(cwd, '.terraform.lock.hcl'), 'lock');
          return '';
        }
        if (args[0] === 'plan') {
          await writeFile(join(cwd, 'approved.tfplan'), 'plan');
          return plan;
        }
        if (args[0] === 'show') {
          // The planned instance, as `tofu show -json` lists it.
          return JSON.stringify({ format_version: '1.2', planned_values: { root_module: { resources: [{
            address: 'google_sql_database_instance.databases["db"]', mode: 'managed', type: 'google_sql_database_instance',
            name: 'databases', index: 'db', values: { name: 'orders', settings: [{ tier: 'db-custom-1-3840', disk_size: 10 }] },
          }] } }, resource_changes: [] });
        }
        return '';
      },
    });
    const applied: PlannedResource[] = [{ id: 'db', resourceType: 'database', spec }];
    const result = await adapter.planEnvironment({
      ...environment, changeId: 'c-1', resourceId: 'db', action: 'plan_apply', protectionTier: 'standard',
      appliedDatabaseWorkloads: applied,
    }, [{ id: 'db', resourceType: 'database', spec: { ...spec, tierPreset: 'small' } }]);
    const lines = result.planOutput.split('\n');
    const start = lines.indexOf('Approximate monthly cost:');
    expect(start).toBeGreaterThan(0);
    // europe-west1: micro 7.665 + 10 GB at 0.17; small 30.149 + 3.75 GB at 5.11 + 10 GB at 0.17.
    expect(lines[start + 1]).toBe('  Database orders: about $51 a month, was about $9 a month. '
      + 'Storage increases on its own with no limit, as before. Set a storage growth limit in its settings to cap it.');
    expect(lines[start + 2]).toBe('  Fixed charges of all resources in this environment: about $51 a month, was about $9 a month.');
    expect(lines[start + 3]).toMatch(/^ {2}Approximate, from Google's list prices of \d{4}-\d{2}-\d{2} for europe-west1, in US dollars\. Prices differ by region\./);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('compares before and after at the live disk size, and names growth that happened on its own separately', async () => {
  const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.plan-cost-test-'));
  try {
    const plan = [
      { type: 'planned_change', change: { action: 'update', resource: { resource_key: 'db', resource_type: 'google_sql_database_instance', resource_name: 'databases' } } },
      { type: 'change_summary', changes: { add: 0, change: 1, remove: 0 } },
    ].map(event => JSON.stringify(event)).join('\n');
    const adapter = new GcpOpenTofuStructuralAdapter({
      stateBucket: 'soldeck-state',
      workDirectory: join(root, 'runs'),
      artifactStore: new InMemoryStructuralArtifactStore(),
      accessToken: async () => 'token',
      // Cloud SQL reports the disk at 70 GB: it grew on its own from the 10 GB Soldeck applied.
      readDatabaseDiskSize: async () => 70,
      execute: async (args, { cwd }) => {
        if (args[0] === 'init') {
          await writeFile(join(cwd, '.terraform.lock.hcl'), 'lock');
          return '';
        }
        if (args[0] === 'plan') {
          await writeFile(join(cwd, 'approved.tfplan'), 'plan');
          return plan;
        }
        if (args[0] === 'show') {
          return JSON.stringify({ format_version: '1.2', planned_values: { root_module: { resources: [{
            address: 'google_sql_database_instance.databases["db"]', mode: 'managed', type: 'google_sql_database_instance',
            name: 'databases', index: 'db', values: { name: 'orders', settings: [{ tier: 'db-f1-micro', disk_size: 70 }] },
          }] } }, resource_changes: [] });
        }
        return '';
      },
    });
    const applied: PlannedResource[] = [{ id: 'db', resourceType: 'database', spec }];
    // An unrelated change: more retained backups. No fixed charge changes.
    const result = await adapter.planEnvironment({
      ...environment, changeId: 'c-2', resourceId: 'db', action: 'plan_apply', protectionTier: 'standard',
      appliedDatabaseWorkloads: applied,
    }, [{ id: 'db', resourceType: 'database', spec: { ...spec, backupRetentionCount: 14 } }]);
    const lines = result.planOutput.split('\n');
    const start = lines.indexOf('Approximate monthly cost:');
    expect(start).toBeGreaterThan(0);
    // europe-west1: 60 GB more SSD at 0.17 is about $10; micro 7.665 + 70 GB at 0.17 is about $20.
    expect(lines[start + 1]).toBe('  Database orders: its disk grew on its own from 10 GB to 70 GB before this change, '
      + '$10 a month more than at 10 GB. The amounts here compare both at 70 GB.');
    expect(lines[start + 2]).toBe('  Database orders: storage increases on its own with no limit, as before. Set a storage growth limit in its settings to cap it.');
    expect(lines[start + 3]).toBe('  Fixed charges of all resources in this environment: about $20 a month.');
    expect(result.planOutput).not.toContain('was about $9');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
