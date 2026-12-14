import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { assertNoStoppedDatabaseUpdate } from '../apps/worker/src/opentofu-plan-checks';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import type { TofuPlanView } from '../packages/gcp/src/structural-apply-recovery';
import { parseDatabaseSpec } from '../packages/core/src/managed-extras';

// Cloud SQL refuses every settings update on a stopped instance except activation policy and
// deletion protection. Such an update must be refused while planning, never fail halfway through an apply.

const here = dirname(fileURLToPath(import.meta.url));

function sqlInstance(policy: string, extra: Record<string, unknown> = {}, settings: Record<string, unknown> = {}) {
  return {
    name: 'dev-db', deletion_protection: false, ...extra,
    settings: [{
      activation_policy: policy, tier: 'db-custom-1-3840', deletion_protection_enabled: false, disk_size: 20,
      user_labels: { 'managed-by': 'soldeck' }, database_flags: [], ...settings,
    }],
  };
}

function view(before: unknown, after: unknown, options: { actions?: string[]; name?: string } = {}): TofuPlanView {
  const name = options.name ?? 'databases';
  return {
    format_version: '1.2', planned_values: { root_module: { resources: [] } },
    resource_changes: [{
      address: `google_sql_database_instance.${name}["db"]`, type: 'google_sql_database_instance', name, mode: 'managed',
      change: { actions: options.actions ?? ['update'], before: before as never, after: after as never },
    } as never],
  };
}

describe('updates to a stopped Cloud SQL instance', () => {
  const stopped = sqlInstance('NEVER');

  it('refuses an unrelated change that would also update a stopped database', () => {
    const plan = view(stopped, sqlInstance('NEVER', {}, { tier: 'db-custom-2-7680' }));
    expect(() => assertNoStoppedDatabaseUpdate(plan, 'assets')).toThrow(
      'This change would also update the database dev-db, which is stopped. Google Cloud does not allow that while it is stopped. ' +
      'Start the database first, then try again. Nothing was changed.');
  });

  it('refuses an explicit edit of the stopped database with "Start the database first"', () => {
    const plan = view(stopped, sqlInstance('NEVER', {}, { database_flags: [{ name: 'max_connections', value: '50' }] }));
    expect(() => assertNoStoppedDatabaseUpdate(plan, 'dev-db')).toThrow(
      'The database dev-db is stopped, and Google Cloud does not allow its settings to change while it is stopped. ' +
      'Start the database first, then save the change again. Nothing was changed.');
  });

  it('names a stopped read replica as a read replica', () => {
    const plan = view({ ...stopped, name: 'dev-db-read' }, { ...sqlInstance('NEVER', {}, { disk_size: 30 }), name: 'dev-db-read' },
      { name: 'read_replicas' });
    expect(() => assertNoStoppedDatabaseUpdate(plan)).toThrow('update the read replica dev-db-read, which is stopped');
  });

  it('allows what Cloud SQL accepts on a stopped instance: deletion protection and activation policy', () => {
    expect(() => assertNoStoppedDatabaseUpdate(view(stopped,
      sqlInstance('NEVER', { deletion_protection: true }, { deletion_protection_enabled: true })), 'dev-db')).not.toThrow();
    expect(() => assertNoStoppedDatabaseUpdate(view(stopped, sqlInstance('ALWAYS')), 'dev-db')).not.toThrow();
  });

  it('backstop: a label-only update of a stopped database is refused up front (main.tf normally ignores it)', () => {
    const labelled = sqlInstance('NEVER', {}, { user_labels: { 'managed-by': 'soldeck', 'soldeck-install': 'x' } });
    expect(() => assertNoStoppedDatabaseUpdate(view(stopped, labelled), 'assets')).toThrow('Start the database first');
  });

  it('treats values only known after apply as unchanged', () => {
    const after = sqlInstance('NEVER');
    delete (after.settings[0] as Record<string, unknown>).disk_size;
    expect(() => assertNoStoppedDatabaseUpdate(view(stopped, after))).not.toThrow();
  });

  it('leaves running databases, deletes and creates alone', () => {
    const resized = sqlInstance('ALWAYS', {}, { tier: 'db-custom-2-7680' });
    expect(() => assertNoStoppedDatabaseUpdate(view(sqlInstance('ALWAYS'), resized), 'dev-db')).not.toThrow();
    expect(() => assertNoStoppedDatabaseUpdate(view(stopped, null, { actions: ['delete'] }))).not.toThrow();
    expect(() => assertNoStoppedDatabaseUpdate(view(null, sqlInstance('ALWAYS'), { actions: ['create'] }))).not.toThrow();
    expect(() => assertNoStoppedDatabaseUpdate({ format_version: '1.2', planned_values: {} })).not.toThrow();
  });

  it('the runner refuses the plan before publishing anything', async () => {
    const root = await mkdtemp(join(here, '.stopped-db-plan-test-'));
    const store = new InMemoryStructuralArtifactStore();
    try {
      const adapter = new GcpOpenTofuStructuralAdapter({
        stateBucket: 'soldeck-state', workDirectory: join(root, 'runs'), artifactStore: store, accessToken: async () => 'token',
        execute: async (args, { cwd }) => {
          if (args[0] === 'init') { await writeFile(join(cwd, '.terraform.lock.hcl'), 'lock'); return ''; }
          if (args[0] === 'plan') {
            await writeFile(join(cwd, 'approved.tfplan'), 'plan');
            return [
              { type: 'planned_change', change: { action: 'update', resource: { resource_key: 'db', resource_type: 'google_sql_database_instance', resource_name: 'databases' } } },
              { type: 'change_summary', changes: { add: 0, change: 1, remove: 0 } },
            ].map(event => JSON.stringify(event)).join('\n');
          }
          if (args[0] === 'show') return JSON.stringify(view(stopped, sqlInstance('NEVER', {}, { tier: 'db-custom-2-7680' })));
          return '';
        },
      });
      const database = parseDatabaseSpec({ name: 'dev-db', postgresVersion: 'POSTGRES_16', tierPreset: 'small', storageGb: 20 });
      await expect(adapter.planEnvironment({
        organizationId: 'org', environmentId: 'env', projectId: 'project', region: 'us-central1',
        changeId: 'c-stopped', resourceId: 'db', action: 'plan_apply', protectionTier: 'standard',
      }, [{ id: 'db', resourceType: 'database', spec: database }])).rejects.toThrow('The database dev-db is stopped');
      expect(await store.list('')).toEqual({ kind: 'ok', value: [] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('main.tf never sends incidental updates to an existing Cloud SQL instance', () => {
  it('both SQL resources ignore activation_policy and user_labels', async () => {
    // If you remove user_labels from ignore_changes, Soldeck's label changes (soldeck-install) reach
    // existing databases again and fail every apply while one is stopped. Replace it only
    // with another guard that keeps labels off stopped instances, and update this test and
    // infra/opentofu/serverless-core/tests/stopped_database_labels.tftest.hcl with it.
    const main = await readFile(join(here, '../infra/opentofu/serverless-core/main.tf'), 'utf8');
    for (const resource of ['databases', 'read_replicas']) {
      const start = main.indexOf(`resource "google_sql_database_instance" "${resource}"`);
      expect(start).toBeGreaterThanOrEqual(0);
      const next = main.indexOf('\nresource "', start + 1);
      const block = main.slice(start, next < 0 ? undefined : next);
      const ignored = /^\s*ignore_changes\s*=\s*(.*)$/m.exec(block)?.[1] ?? '';
      expect(ignored, resource).toMatch(/settings\[0\]\.user_labels/);
      expect(ignored, resource).toMatch(/settings\[0\]\.activation_policy/);
    }
  });
});
