/**
 * The worker never deletes a Cloud SQL primary without a confirmed backup choice, and deletes it
 * itself (with Cloud SQL's final backup parameters) before OpenTofu applies the rest of the change.
 * No real GCP: OpenTofu and the Cloud SQL Admin API are both fakes.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { OpenTofuEnvironment } from '../packages/core/src/managed-resources';
import type { EnvironmentDestroyContext } from '../packages/core/src/audit-teardown';
import type { CloudSqlInstanceDeletion } from '../packages/core/src/database-deletion';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { artifactJson, readArtifact, structuralPlanKey } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import {
  CloudSqlDeletionRefusedError, CloudSqlHttpError, DatabaseDeletionChoiceMissingError, deleteCloudSqlInstances,
  plannedSqlDeletions, requireDeletionChoices, stateSqlInstances, type CloudSqlHttp,
  type PlannedSqlDeletions,
} from '../apps/worker/src/cloud-sql-instance-deletion';
import { plannedConnectionDeletions, removeServiceNetworkingPeerings, stateConnectionNetworks } from '../apps/worker/src/service-networking-peering';

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-db', resourceId: 'db', action: 'destroy',
};
const backendState = 'soldeck/org-1/env-1/default.tfstate';

const deletePrimary = {
  address: 'google_sql_database_instance.databases["db"]', type: 'google_sql_database_instance', mode: 'managed',
  change: { actions: ['delete'], before: { name: 'orders-db', settings: [{ activation_policy: 'ALWAYS' }] } },
};
const deleteReplica = {
  address: 'google_sql_database_instance.read_replicas["db/orders-db-r1"]', type: 'google_sql_database_instance', mode: 'managed',
  change: { actions: ['delete'], before: { name: 'orders-db-r1', master_instance_name: 'example-project:orders-db' } },
};
const updateService = {
  address: 'google_cloud_run_v2_service.services["api"]', type: 'google_cloud_run_v2_service', mode: 'managed',
  change: { actions: ['update'], before: { name: 'api' }, after: { name: 'api' } },
};
const plannedValues = { root_module: { resources: [] } };
const noChanges = JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 0, remove: 0 } });
const view = (changes: unknown[]) => JSON.stringify({ format_version: '1.2', planned_values: plannedValues, resource_changes: changes });

const finalBackup = (days: number, keepExistingBackups = false): CloudSqlInstanceDeletion =>
  ({ instanceName: 'orders-db', backup: { mode: 'final_backup', retentionDays: days, keepExistingBackups } });

type Call = { method: string; url: URL; body?: unknown };
/** Fake Cloud SQL Admin API. Every mutation finishes at once (operation status DONE). */
function fakeSql(instance: { state: string; activationPolicy?: string; deletionProtectionEnabled?: boolean } | null, refuseDelete?: string) {
  const calls: Call[] = [];
  const http: CloudSqlHttp = {
    async json<T>(url: string, init: { method?: string; body?: unknown } = {}) {
      const method = init.method ?? 'GET';
      calls.push({ method, url: new URL(url), ...(init.body === undefined ? {} : { body: init.body }) });
      if (method === 'GET' && url.includes('/instances/')) {
        if (!instance) throw new CloudSqlHttpError(404, 'not found');
        return { name: 'orders-db', state: instance.state, settings: {
          activationPolicy: instance.activationPolicy ?? 'ALWAYS', deletionProtectionEnabled: instance.deletionProtectionEnabled === true,
        } } as T;
      }
      if (method === 'PATCH' && instance && (init.body as { settings?: { deletionProtectionEnabled?: boolean } }).settings?.deletionProtectionEnabled === false) {
        instance.deletionProtectionEnabled = false;
      }
      // What Cloud SQL answers instances.delete on a protected instance.
      if (method === 'DELETE' && instance?.deletionProtectionEnabled) {
        throw new CloudSqlHttpError(400, 'The instance is protected. Please disable the deletion protection and try again.');
      }
      if (method === 'DELETE' && refuseDelete) throw new CloudSqlHttpError(400, refuseDelete);
      return { name: 'op-' + calls.length, status: 'DONE' } as T;
    },
  };
  return { http, calls };
}

async function fixture(approvedChanges: unknown[], remainingAfterDelete: unknown[]) {
  const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.final-backup-test-'));
  const store = new InMemoryStructuralArtifactStore();
  let serial = 0;
  let sqlDeleted = false;
  const applied: string[] = [];
  const plans: string[][] = [];
  const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
    if (args[0] === 'init') {
      await writeFile(join(cwd, '.terraform.lock.hcl'), 'lock');
      return '';
    }
    if (args[0] === 'plan') {
      plans.push([...args]);
      await writeFile(join(cwd, args.find(arg => arg.startsWith('-out='))!.slice(5)), 'binary plan');
      // OpenTofu's change summary counts what the plan deletes, as `tofu plan -json` reports it.
      const removed = args.includes('-out=after-sql-delete.tfplan') ? 0
        : approvedChanges.filter(change => (change as typeof deletePrimary).change.actions.includes('delete')).length;
      return removed ? JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 0, remove: removed } }) : noChanges;
    }
    if (args[0] === 'show') {
      if (!args[2]) return JSON.stringify({ format_version: '1.2', values: plannedValues });
      if (args[2] === 'after-sql-delete.tfplan') return view(remainingAfterDelete);
      return view(approvedChanges);
    }
    if (args[0] === 'apply') {
      applied.push(args.at(-1)!);
      if (args.at(-1) === 'approved.tfplan' && approvedChanges.some(change => (change as typeof deletePrimary).type === 'google_sql_database_instance')) {
        // What the google provider does when the instance is already gone.
        throw new Error('Error, failed to delete instance orders-db: googleapi: Error 404');
      }
      const previous = await readArtifact(store, backendState);
      await store.put(backendState, artifactJson({ lineage: 'lineage', serial: ++serial }), previous?.generation ?? '0');
      return '';
    }
    return '';
  });
  const fake = { current: fakeSql({ state: 'RUNNABLE' }) };
  const adapter = new GcpOpenTofuStructuralAdapter({
    stateBucket: 'state', artifactStore: store, workDirectory: root, execute, accessToken: async () => 'token',
    reconcileRuntimeIam: async () => {}, sleep: async () => {}, cloudSqlHttp: () => {
      sqlDeleted = true;
      return fake.current.http;
    },
  });
  const journal = async (planRef: string) =>
    JSON.parse((await readArtifact(store, structuralPlanKey(environment, planRef) + '/apply.json'))!.bytes.toString());
  return {
    adapter, execute, applied, plans, fake, journal, sqlDeleted: () => sqlDeleted,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function withFixture(approved: unknown[], remaining: unknown[], test: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture(approved, remaining);
  try {
    await test(f);
  } finally {
    await f.cleanup();
  }
}

describe('planned Cloud SQL deletions', () => {
  it('finds deleted primaries and only the replicas of those primaries', () => {
    const otherReplica = { ...deleteReplica, address: 'x', change: { actions: ['delete'], before: { name: 'other-r1', master_instance_name: 'p:other' } } };
    const updated = { ...deletePrimary, change: { ...deletePrimary.change, actions: ['update'] } };
    const plan = JSON.parse(view([deletePrimary, deleteReplica, otherReplica, updated, updateService]));
    expect(plannedSqlDeletions(plan)).toEqual({
      primaries: [{ address: deletePrimary.address, name: 'orders-db' }],
      replicas: [{ address: deleteReplica.address, name: 'orders-db-r1', primaryName: 'orders-db' }],
    });
    expect(stateSqlInstances({ values: { root_module: { resources: [
      { address: deletePrimary.address, mode: 'managed', type: 'google_sql_database_instance', values: { name: 'orders-db' } },
    ] } } }).primaries.map(primary => primary.name)).toEqual(['orders-db']);
  });

  it('refuses a primary without a confirmed choice', () => {
    const primaries = [{ address: 'a', name: 'orders-db' }, { address: 'b', name: 'billing-db' }];
    expect(() => requireDeletionChoices(primaries, [finalBackup(30)])).toThrow(DatabaseDeletionChoiceMissingError);
    expect(() => requireDeletionChoices(primaries, undefined)).toThrow(/without a confirmed backup choice/);
    expect(requireDeletionChoices(primaries.slice(0, 1), [finalBackup(30)]).get('orders-db')).toEqual(finalBackup(30).backup);
  });
});

describe('deleting a Cloud SQL instance with a final backup', () => {
  const deletions: PlannedSqlDeletions = { primaries: [{ address: 'a', name: 'orders-db' }], replicas: [] };
  const run = (sql: ReturnType<typeof fakeSql>, backup = finalBackup(30).backup, extra = deletions) => deleteCloudSqlInstances({
    projectId: 'example-project', deletions: extra, choices: new Map([['orders-db', backup]]), http: sql.http, sleep: async () => {},
  });

  it('says "1 day", not "1 days" (seen live)', async () => {
    await expect(run(fakeSql({ state: 'RUNNABLE' }), finalBackup(1).backup))
      .resolves.toEqual(['Deleted orders-db. Cloud SQL keeps its final backup for 1 day.']);
  });

  it('passes the final backup parameters to instances.delete', async () => {
    const sql = fakeSql({ state: 'RUNNABLE' });
    await expect(run(sql, finalBackup(14).backup)).resolves.toEqual(['Deleted orders-db. Cloud SQL keeps its final backup for 14 days.']);
    const remove = sql.calls.find(call => call.method === 'DELETE')!;
    expect(remove.url.pathname).toBe('/v1/projects/example-project/instances/orders-db');
    expect(remove.url.searchParams.get('enableFinalBackup')).toBe('true');
    expect(remove.url.searchParams.get('finalBackupTtlDays')).toBe('14');
    expect(remove.url.searchParams.get('finalBackupDescription')).toContain('orders-db');
    expect(sql.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  it('asks for a final backup of a stopped instance too, without touching its settings', async () => {
    const sql = fakeSql({ state: 'STOPPED', activationPolicy: 'NEVER' });
    await run(sql);
    expect(sql.calls.map(call => call.method)).toEqual(['GET', 'DELETE']);
    expect(sql.calls[1].url.searchParams.get('enableFinalBackup')).toBe('true');
  });

  it('keeps existing backups on a running instance by setting retainBackupsOnDelete first', async () => {
    const sql = fakeSql({ state: 'RUNNABLE' });
    await run(sql, finalBackup(30, true).backup);
    expect(sql.calls.map(call => call.method)).toEqual(['GET', 'PATCH', 'DELETE']);
    expect(sql.calls[1].body).toEqual({ settings: { retainBackupsOnDelete: true } });
  });

  it('refuses "keep existing backups" on a stopped instance before deleting anything', async () => {
    const sql = fakeSql({ state: 'STOPPED', activationPolicy: 'NEVER' });
    await expect(run(sql, finalBackup(30, true).backup)).rejects.toThrow(CloudSqlDeletionRefusedError);
    await expect(run(sql, finalBackup(30, true).backup)).rejects.toThrow(/is stopped.*Nothing was deleted/);
    expect(sql.calls.some(call => call.method !== 'GET')).toBe(false);
  });

  it('falls back to a plain refusal with options when Cloud SQL cannot take the final backup', async () => {
    const sql = fakeSql({ state: 'STOPPED', activationPolicy: 'NEVER' }, 'Final backup is not supported for this instance.');
    const refusal = run(sql);
    await expect(refusal).rejects.toThrow(CloudSqlDeletionRefusedError);
    await expect(run(sql)).rejects.toThrow(/could not take a final backup of orders-db, so Soldeck did not delete it.*start it.*export.*keep the database.*without a final backup/);
  });

  it('deletes without a final backup only when that was chosen', async () => {
    const sql = fakeSql({ state: 'RUNNABLE' });
    await expect(run(sql, { mode: 'none' })).resolves.toEqual(['Deleted orders-db without a final backup.']);
    const remove = sql.calls.find(call => call.method === 'DELETE')!;
    expect(remove.url.searchParams.get('enableFinalBackup')).toBe('false');
    expect(remove.url.searchParams.has('finalBackupTtlDays')).toBe(false);
  });

  it('deletes replicas of the primary first and treats an instance that is already gone as deleted', async () => {
    const sql = fakeSql(null);
    await expect(run(sql, finalBackup(30).backup, {
      primaries: [{ address: 'a', name: 'orders-db' }], replicas: [{ address: 'r', name: 'orders-db-r1', primaryName: 'orders-db' }],
    })).resolves.toEqual(['Deleted read replica orders-db-r1.', 'Cloud SQL instance orders-db was already deleted.']);
    expect(sql.calls.map(call => `${call.method} ${call.url.pathname.split('/').pop()}`))
      .toEqual(['DELETE orders-db-r1', 'GET orders-db']);
  });

  it('never runs without a choice for the instance', async () => {
    const sql = fakeSql({ state: 'RUNNABLE' });
    await expect(deleteCloudSqlInstances({
      projectId: 'example-project', deletions, choices: new Map(), http: sql.http,
    })).rejects.toThrow(DatabaseDeletionChoiceMissingError);
    expect(sql.calls).toEqual([]);
  });
});

describe('structural apply of a database removal', () => {
  it('refuses to plan the deletion without a confirmed choice', () => withFixture([deletePrimary], [], async ({ adapter }) => {
    await expect(adapter.planEnvironment(environment, [])).rejects.toThrow(/will not delete the Cloud SQL instance orders-db without a confirmed backup choice/);
  }));

  it('deletes the instance with its final backup, then applies only the approved remainder', () =>
    withFixture([deletePrimary, updateService], [updateService], async ({ adapter, applied, plans, fake, journal }) => {
      const confirmed = { ...environment, databaseDeletions: [finalBackup(14)] };
      const plan = await adapter.planEnvironment(confirmed, []);
      expect(plan.planOutput).toContain('A final backup of orders-db is kept for 14 days after deletion');
      await expect(adapter.applyEnvironment(confirmed, plan.planRef)).resolves.toEqual({ nativeName: '' });
      const remove = fake.current.calls.find(call => call.method === 'DELETE')!;
      expect(remove.url.searchParams.get('enableFinalBackup')).toBe('true');
      expect(remove.url.searchParams.get('finalBackupTtlDays')).toBe('14');
      // The saved plan (whose provider delete would fail with 404) is not applied; the re-plan is.
      expect(applied).toEqual(['after-sql-delete.tfplan']);
      expect(plans.at(-1)).toContain('-out=after-sql-delete.tfplan');
      expect((await journal(plan.planRef)).phase).toBe('complete');
    }));

  it('refuses at apply time when the choice is gone, before touching Cloud SQL', () =>
    withFixture([deletePrimary], [], async ({ adapter, applied, sqlDeleted }) => {
      const plan = await adapter.planEnvironment({ ...environment, databaseDeletions: [finalBackup(30)] }, []);
      await expect(adapter.applyEnvironment(environment, plan.planRef)).rejects.toThrow(DatabaseDeletionChoiceMissingError);
      expect(sqlDeleted()).toBe(false);
      expect(applied).toEqual([]);
    }));

  it('fails plainly, without running OpenTofu, when Cloud SQL refuses the final backup', () =>
    withFixture([deletePrimary], [], async ({ adapter, applied, fake }) => {
      fake.current = fakeSql({ state: 'STOPPED', activationPolicy: 'NEVER' }, 'Final backup is not supported.');
      const confirmed = { ...environment, databaseDeletions: [finalBackup(30)] };
      const plan = await adapter.planEnvironment(confirmed, []);
      const result = adapter.applyEnvironment(confirmed, plan.planRef);
      await expect(result).rejects.toThrow(/could not take a final backup of orders-db/);
      await expect(result).rejects.not.toHaveProperty('name', 'StructuralApplyOutcomeUnknownError');
      expect(applied).toEqual([]);
    }));

  it('stops when the remainder is not what was approved', () =>
    withFixture([deletePrimary], [updateService], async ({ adapter, applied }) => {
      const confirmed = { ...environment, databaseDeletions: [finalBackup(30)] };
      const plan = await adapter.planEnvironment(confirmed, []);
      await expect(adapter.applyEnvironment(confirmed, plan.planRef)).rejects.toThrow();
      expect(applied).toEqual([]);
    }));
});

/**
 * A database whose first apply failed after Google created the instance: OpenTofu keeps the instance
 * in its state with the deletion protection Soldeck asked for (the `before` values are those of
 * `tofu show -json` for a google_sql_database_instance), while Soldeck never recorded it as applied.
 */
const deleteProtectedPrimary = {
  ...deletePrimary,
  change: { actions: ['delete'], before: { name: 'orders-db', deletion_protection: true,
    settings: [{ activation_policy: 'ALWAYS', deletion_protection_enabled: true }] } },
};
const attemptedDatabase = { id: 'db', resourceType: 'database' as const, spec: { name: 'orders-db', deletionProtection: true } };

describe('a protected database left by a change that did not finish', () => {
  it('can be deleted: the preview says so, and Soldeck turns the protection off just before it deletes it', () =>
    withFixture([deleteProtectedPrimary], [], async ({ adapter, fake, applied }) => {
      fake.current = fakeSql({ state: 'RUNNABLE', deletionProtectionEnabled: true });
      const confirmed = { ...environment, databaseDeletions: [finalBackup(7)], appliedDatabaseWorkloads: [],
        attemptedSpecs: [attemptedDatabase] } as unknown as OpenTofuEnvironment;
      const plan = await adapter.planEnvironment(confirmed, []);
      expect(plan.planOutput).toContain('orders-db was created by a change that did not finish, with deletion protection on.');
      await adapter.applyEnvironment(confirmed, plan.planRef);
      expect(fake.current.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.body ?? null])).toEqual([
        ['PATCH', { settings: { deletionProtectionEnabled: false } }], ['DELETE', null],
      ]);
      expect(applied).toEqual([]);
    }));

  it('keeps the rule for a database Soldeck applied: turn the protection off first', () =>
    withFixture([deleteProtectedPrimary], [], async ({ adapter }) => {
      const confirmed = { ...environment, databaseDeletions: [finalBackup(7)], attemptedSpecs: [attemptedDatabase],
        appliedDatabaseWorkloads: [attemptedDatabase] } as unknown as OpenTofuEnvironment;
      await expect(adapter.planEnvironment(confirmed, [])).rejects.toThrow(
        'Apply database settings with deletion protection disabled before deleting Cloud SQL instance orders-db.');
    }));

  it('keeps the rule when nothing on record says Soldeck set that protection', () =>
    withFixture([deleteProtectedPrimary], [], async ({ adapter }) => {
      await expect(adapter.planEnvironment({ ...environment, databaseDeletions: [finalBackup(7)] }, []))
        .rejects.toThrow(/deletion protection disabled before deleting Cloud SQL instance orders-db/);
    }));

  it('says a stopped one must be started first, and deletes nothing', async () => {
    const sql = fakeSql({ state: 'STOPPED', activationPolicy: 'NEVER', deletionProtectionEnabled: true });
    await expect(deleteCloudSqlInstances({
      projectId: 'example-project', deletions: { primaries: [{ address: 'a', name: 'orders-db' }], replicas: [] },
      choices: new Map([['orders-db', finalBackup(7).backup]]), http: sql.http, sleep: async () => {}, unprotect: new Set(['orders-db']),
    })).rejects.toThrow(/is stopped.*Nothing was deleted/);
    expect(sql.calls.every(call => call.method === 'GET')).toBe(true);
  });

  it('is deleted by an environment teardown too', () =>
    withFixture([deleteProtectedPrimary], [], async ({ adapter, fake }) => {
      fake.current = fakeSql({ state: 'RUNNABLE', deletionProtectionEnabled: true });
      const context: EnvironmentDestroyContext = {
        teardownId: '00000000-0000-4000-8000-000000000001', organizationId: 'org-1', environmentId: 'env-1',
        environmentName: 'dev', cloudTargetId: 'target-1', projectId: 'example-project', region: 'us-central1',
        managedResources: [{ id: 'db', resourceType: 'database', name: 'orders-db', spec: { name: 'orders-db' }, applied: false }],
        databaseDeletions: [finalBackup(7)],
      };
      const plan = await adapter.planEnvironmentDestroy(context);
      expect(plan.preview).toContain('orders-db was created by a change that did not finish');
      await adapter.destroyEnvironment(context, plan);
      expect(fake.current.calls.filter(call => call.method !== 'GET').map(call => call.method)).toEqual(['PATCH', 'DELETE']);
      // An applied database in a teardown keeps the rule.
      await expect(adapter.planEnvironmentDestroy({ ...context, managedResources: [{ ...context.managedResources[0], applied: true }] }))
        .rejects.toThrow(/deletion protection disabled before deleting Cloud SQL instance orders-db/);
    }));
});

describe('a database with deletion protection on that the user confirmed deleting', () => {
  const confirmedChoice = { ...finalBackup(7), turnOffDeletionProtection: true as const };
  const teardown = (overrides: Partial<EnvironmentDestroyContext> = {}): EnvironmentDestroyContext => ({
    teardownId: '00000000-0000-4000-8000-000000000001', organizationId: 'org-1', environmentId: 'env-1',
    environmentName: 'dev', cloudTargetId: 'target-1', projectId: 'example-project', region: 'us-central1',
    managedResources: [{ id: 'db', resourceType: 'database', name: 'orders-db', spec: { name: 'orders-db', deletionProtection: true }, applied: true }],
    databaseDeletions: [confirmedChoice], ...overrides,
  });

  it('is deleted in one teardown: the preview names it, Soldeck turns the protection off, then deletes it', () =>
    withFixture([deleteProtectedPrimary], [], async ({ adapter, fake }) => {
      fake.current = fakeSql({ state: 'RUNNABLE', deletionProtectionEnabled: true });
      const plan = await adapter.planEnvironmentDestroy(teardown());
      expect(plan.preview).toContain('Database orders-db has deletion protection on. You confirmed that Soldeck turns it off just before it deletes orders-db.');
      await adapter.destroyEnvironment(teardown(), plan);
      expect(fake.current.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.body ?? null])).toEqual([
        ['PATCH', { settings: { deletionProtectionEnabled: false } }], ['DELETE', null],
      ]);
    }));

  it('is refused without that confirmation, and always in a Protected environment', () =>
    withFixture([deleteProtectedPrimary], [], async ({ adapter, fake }) => {
      fake.current = fakeSql({ state: 'RUNNABLE', deletionProtectionEnabled: true });
      await expect(adapter.planEnvironmentDestroy(teardown({ databaseDeletions: [finalBackup(7)] })))
        .rejects.toThrow('Database orders-db has deletion protection on. Nothing was deleted.');
      await expect(adapter.planEnvironmentDestroy(teardown({ protectionTier: 'protected' })))
        .rejects.toThrow('dev is a Protected environment: deletion protection is always on for its databases');
      // Protected in Google Cloud only (set outside Soldeck): the plan refuses it too, unless confirmed.
      const outside = { managedResources: [{ id: 'db', resourceType: 'database' as const, name: 'orders-db', spec: { name: 'orders-db' }, applied: true }] };
      await expect(adapter.planEnvironmentDestroy(teardown({ ...outside, databaseDeletions: [finalBackup(7)] })))
        .rejects.toThrow(/deletion protection disabled before deleting Cloud SQL instance orders-db/);
      // Checked again before anything is deleted: without the confirmation by then, nothing is deleted.
      const plan = await adapter.planEnvironmentDestroy(teardown());
      await expect(adapter.destroyEnvironment(teardown({ databaseDeletions: [finalBackup(7)] }), plan))
        .rejects.toThrow(/deletion protection disabled before deleting Cloud SQL instance orders-db/);
      expect(fake.current.calls.filter(call => call.method !== 'GET')).toEqual([]);
    }));

  it('is deleted from its own page in one change, with its read replica', () =>
    withFixture([deleteProtectedPrimary, { ...deleteReplica, change: { actions: ['delete'], before: {
      ...deleteReplica.change.before, master_instance_name: 'orders-db', deletion_protection: true,
      settings: [{ deletion_protection_enabled: true }] } } }], [], async ({ adapter, fake }) => {
      fake.current = fakeSql({ state: 'RUNNABLE', deletionProtectionEnabled: true });
      const confirmed = { ...environment, databaseDeletions: [confirmedChoice], appliedDatabaseWorkloads: [attemptedDatabase] } as unknown as OpenTofuEnvironment;
      const plan = await adapter.planEnvironment(confirmed, []);
      expect(plan.planOutput).toContain('Database orders-db has deletion protection on. You confirmed');
      expect(plan.planOutput).toContain('Read replica orders-db-r1 of orders-db has deletion protection on too.');
      await adapter.applyEnvironment(confirmed, plan.planRef);
      expect(fake.current.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.url.pathname.split('/').at(-1)])).toEqual([
        // The fake keeps one protection flag for both instances, so the primary reads as unprotected by then.
        ['PATCH', 'orders-db-r1'], ['DELETE', 'orders-db-r1'], ['DELETE', 'orders-db'],
      ]);
      await expect(adapter.planEnvironment({ ...confirmed, protectionTier: 'protected' }, []))
        .rejects.toThrow(/deletion protection disabled before deleting Cloud SQL instance/);
    }));
});

describe('environment teardown with databases', () => {
  const context = (databaseDeletions?: CloudSqlInstanceDeletion[]): EnvironmentDestroyContext => ({
    teardownId: '00000000-0000-4000-8000-000000000001', organizationId: 'org-1', environmentId: 'env-1',
    environmentName: 'dev', cloudTargetId: 'target-1', projectId: 'example-project', region: 'us-central1',
    managedResources: [{ id: 'db', resourceType: 'database', name: 'orders-db', spec: { name: 'orders-db' } }],
    ...(databaseDeletions ? { databaseDeletions } : {}),
  });

  it('refuses to plan a teardown that deletes a database without a choice', () => withFixture([deletePrimary], [], async ({ adapter }) => {
    await expect(adapter.planEnvironmentDestroy(context())).rejects.toThrow(DatabaseDeletionChoiceMissingError);
  }));

  it('deletes the database with its final backup, then destroys the rest', () =>
    withFixture([deletePrimary], [], async ({ adapter, applied, plans, fake }) => {
      const confirmed = context([finalBackup(7)]);
      const plan = await adapter.planEnvironmentDestroy(confirmed);
      expect(plan.preview).toContain('A final backup of orders-db is kept for 7 days after deletion');
      await adapter.destroyEnvironment(confirmed, plan);
      expect(fake.current.calls.find(call => call.method === 'DELETE')!.url.searchParams.get('finalBackupTtlDays')).toBe('7');
      expect(plans.at(-1)).toEqual(expect.arrayContaining(['-destroy', '-out=after-sql-delete.tfplan']));
      expect(applied).toEqual([]);
    }));

  it('refuses the unsaved destroy without a choice, before deleting anything', () => withFixture([], [], async ({ adapter, execute, sqlDeleted }) => {
    execute.mockImplementation(async (args: readonly string[]) => args[0] === 'show' && !args[2]
      ? JSON.stringify({ format_version: '1.2', values: { root_module: { resources: [
        { address: deletePrimary.address, mode: 'managed', type: 'google_sql_database_instance', values: { name: 'orders-db' } },
      ] } } })
      : '');
    await expect(adapter.destroyEnvironment(context())).rejects.toThrow(DatabaseDeletionChoiceMissingError);
    expect(sqlDeleted()).toBe(false);
    expect(execute.mock.calls.some(([args]) => args[0] === 'destroy')).toBe(false);
  }));
});

/**
 * Found live: Google refuses to delete a private service connection for a long time after
 * the Cloud SQL instance on it is deleted, so the worker removes the peering on the network's side.
 */
describe('private service connection of a deleted database', () => {
  const deleteConnection = {
    address: 'google_service_networking_connection.private[0]', type: 'google_service_networking_connection', mode: 'managed',
    change: { actions: ['delete'], before: { network: 'projects/example-project/global/networks/soldeck-abc123', service: 'servicenetworking.googleapis.com' } },
  };
  const deleteNetwork = {
    address: 'google_compute_network.private[0]', type: 'google_compute_network', mode: 'managed',
    change: { actions: ['delete'], before: { name: 'soldeck-abc123' } },
  };

  /** Fake Compute Engine beside the fake Cloud SQL: one network, with or without the peering. */
  function fakeGoogle(options: { peering?: boolean; network?: boolean; refuse?: string; operationError?: string } = {}) {
    const sql = fakeSql({ state: 'RUNNABLE' });
    const calls: Call[] = [];
    let peered = options.peering ?? true;
    const http: CloudSqlHttp = {
      async json<T>(url: string, init: { method?: string; body?: unknown } = {}) {
        if (!url.startsWith('https://compute.googleapis.com/')) {
          const answer = await sql.http.json<T>(url, init as Parameters<CloudSqlHttp['json']>[1]);
          calls.push(sql.calls.at(-1)!);
          return answer;
        }
        const method = init.method ?? 'GET';
        calls.push({ method, url: new URL(url), ...(init.body === undefined ? {} : { body: init.body }) });
        if (url.endsWith('/removePeering')) {
          if (options.refuse) throw new CloudSqlHttpError(403, options.refuse);
          peered = false;
          return { name: 'op-peering', status: 'RUNNING' } as T;
        }
        if (url.includes('/global/operations/')) {
          return { name: 'op-peering', status: 'DONE', ...(options.operationError ? { error: { errors: [{ message: options.operationError }] } } : {}) } as T;
        }
        if (options.network === false) throw new CloudSqlHttpError(404, 'not found');
        return { name: 'soldeck-abc123', peerings: peered ? [{ name: 'servicenetworking-googleapis-com' }, { name: 'other' }] : [{ name: 'other' }] } as T;
      },
    };
    return { http, calls, peered: () => peered };
  }
  const remove = (google: ReturnType<typeof fakeGoogle>, networks = ['soldeck-abc123']) =>
    removeServiceNetworkingPeerings({ projectId: 'example-project', networks, http: google.http, sleep: async () => {} });
  const paths = (calls: Call[]) => calls.map(call => `${call.method} ${call.url.pathname.split('/').slice(-2).join('/')}`);

  it('finds the networks whose connection a plan or a state holds', () => {
    const kept = { ...deleteConnection, address: 'kept', change: { ...deleteConnection.change, actions: ['no-op'] } };
    expect(plannedConnectionDeletions(JSON.parse(view([deleteConnection, deleteConnection, kept, deleteNetwork, deletePrimary]))))
      .toEqual(['soldeck-abc123']);
    expect(plannedConnectionDeletions(JSON.parse(view([deleteNetwork])))).toEqual([]);
    expect(stateConnectionNetworks({ values: { root_module: { resources: [
      { mode: 'managed', type: 'google_service_networking_connection', values: { network: 'https://www.googleapis.com/compute/v1/projects/p/global/networks/soldeck-abc123' } },
      { mode: 'managed', type: 'google_compute_network', values: { name: 'other' } },
      { mode: 'managed', type: 'google_service_networking_connection', values: { network: 'not a name!' } },
    ] } } })).toEqual(['soldeck-abc123']);
    expect(stateConnectionNetworks({})).toEqual([]);
  });

  it('removes only the service networking peering and waits for Google to finish', async () => {
    const google = fakeGoogle();
    await expect(remove(google)).resolves.toEqual(['Removed the private service connection of the network soldeck-abc123.']);
    expect(paths(google.calls)).toEqual(['GET networks/soldeck-abc123', 'POST soldeck-abc123/removePeering', 'GET operations/op-peering']);
    expect(google.calls[1].body).toEqual({ name: 'servicenetworking-googleapis-com' });
    expect(google.calls[1].url.pathname).toBe('/compute/v1/projects/example-project/global/networks/soldeck-abc123/removePeering');
  });

  it('changes nothing when the peering or the network is already gone', async () => {
    const unpeered = fakeGoogle({ peering: false });
    await expect(remove(unpeered)).resolves.toEqual([]);
    expect(unpeered.calls.map(call => call.method)).toEqual(['GET']);
    await expect(remove(fakeGoogle({ network: false }))).resolves.toEqual([]);
    await expect(remove(fakeGoogle(), [])).resolves.toEqual([]);
  });

  it('reports a refusal by Google in a log line and does not throw', async () => {
    await expect(remove(fakeGoogle({ refuse: "Required 'compute.networks.removePeering' permission" }))).resolves.toEqual([
      "Google did not remove the private service connection of the network soldeck-abc123. Google said: Required 'compute.networks.removePeering' permission",
    ]);
    await expect(remove(fakeGoogle({ operationError: 'The peering is in use.' }))).resolves.toEqual([
      'Google did not remove the private service connection of the network soldeck-abc123. Google said: The peering is in use.',
    ]);
  });

  it('stops when the change is cancelled', async () => {
    const abort = new AbortController();
    abort.abort();
    const google = fakeGoogle();
    await expect(removeServiceNetworkingPeerings({ projectId: 'example-project', networks: ['soldeck-abc123'], http: google.http, signal: abort.signal }))
      .rejects.toThrow();
    expect(google.calls).toEqual([]);
  });

  it('removes the peering after the database is deleted and before the rest is planned', () =>
    withFixture([deletePrimary, deleteConnection, deleteNetwork], [deleteNetwork], async ({ adapter, applied, plans, fake, execute }) => {
      const google = fakeGoogle();
      fake.current = google;
      const confirmed = { ...environment, databaseDeletions: [finalBackup(1)] };
      const plan = await adapter.planEnvironment(confirmed, []);
      const plansBefore = plans.length;
      let peeredAtRemainderPlan: boolean | undefined;
      const run = execute.getMockImplementation()!;
      execute.mockImplementation(async (args, options) => {
        if (args[0] === 'plan' && plans.length === plansBefore) peeredAtRemainderPlan = google.peered();
        return run(args, options);
      });
      await adapter.applyEnvironment(confirmed, plan.planRef);
      const order = paths(google.calls);
      expect(order.indexOf('DELETE instances/orders-db')).toBeGreaterThanOrEqual(0);
      expect(order.indexOf('POST soldeck-abc123/removePeering')).toBeGreaterThan(order.indexOf('DELETE instances/orders-db'));
      expect(peeredAtRemainderPlan).toBe(false);
      expect(applied).toEqual(['after-sql-delete.tfplan']);
    }));

  it('does the same on a retry that has only the connection and the network left', () =>
    withFixture([deleteConnection, deleteNetwork], [deleteNetwork], async ({ adapter, applied, fake }) => {
      const google = fakeGoogle();
      fake.current = google;
      const plan = await adapter.planEnvironment(environment, []);
      await adapter.applyEnvironment(environment, plan.planRef);
      expect(paths(google.calls)).toEqual(['GET networks/soldeck-abc123', 'POST soldeck-abc123/removePeering', 'GET operations/op-peering']);
      // The saved plan would ask Service Networking to delete the connection, which Google refuses.
      expect(applied).toEqual(['after-sql-delete.tfplan']);
    }));

  it('leaves a change that deletes no connection on the ordinary path', () =>
    withFixture([updateService], [], async ({ adapter, applied, sqlDeleted }) => {
      const plan = await adapter.planEnvironment(environment, []);
      await adapter.applyEnvironment(environment, plan.planRef);
      expect(applied).toEqual(['approved.tfplan']);
      expect(sqlDeleted()).toBe(false);
    }));

  it('removes the peering of a whole environment before the unsaved destroy', () => withFixture([], [], async ({ adapter, execute, fake }) => {
    const google = fakeGoogle();
    fake.current = google;
    let peeredAtDestroy: boolean | undefined;
    execute.mockImplementation(async (args: readonly string[]) => {
      if (args[0] === 'destroy') peeredAtDestroy = google.peered();
      return args[0] === 'show' && !args[2]
        ? JSON.stringify({ format_version: '1.2', values: { root_module: { resources: [
          { address: deleteConnection.address, mode: 'managed', type: 'google_service_networking_connection', values: deleteConnection.change.before },
        ] } } })
        : '';
    });
    await adapter.destroyEnvironment({
      teardownId: '00000000-0000-4000-8000-000000000001', organizationId: 'org-1', environmentId: 'env-1',
      environmentName: 'dev', cloudTargetId: 'target-1', projectId: 'example-project', region: 'us-central1', managedResources: [],
    });
    expect(peeredAtDestroy).toBe(false);
  }));
});
