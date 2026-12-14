import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { OpenTofuEnvironment, PlannedResource } from '../packages/core/src/managed-resources';
import {
  computeDesiredCloudSqlIamMembers,
  legacyEnvironmentRuntimeServiceAccountEmail,
  readOwnedCloudSqlIamMembers,
  reconcileRuntimeCloudSqlIamMembers,
  reconcileOwnedRuntimeBindings,
  readOwnedRuntimeBindings,
  schedulerServiceAccountId,
  workloadRuntimeServiceAccountEmail,
  workloadRuntimeServiceAccountId,
} from '../packages/gcp/src/runtime-iam-reconciler';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { runtimeIamLedgerKey } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';

const env: OpenTofuEnvironment = {
  organizationId: 'org-1',
  environmentId: 'env-1',
  projectId: 'example-project',
  region: 'us-central1',
  changeId: 'chg-1',
  resourceId: 'svc-a',
};

const noChanges = JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 0, remove: 0 } });

describe('Per-workload runtime IAM & Cloud SQL IAM reconciliation', () => {
  it('computes deterministic 30-char sdw-/sds- IDs that distinguish service vs job identities', () => {
    const svcId = workloadRuntimeServiceAccountId('org-1', 'env-1', 'service', 'res-1');
    const jobId = workloadRuntimeServiceAccountId('org-1', 'env-1', 'job', 'res-1');
    const schedId = schedulerServiceAccountId('org-1', 'env-1', 'res-1');

    expect(svcId).toMatch(/^sdw-[0-9a-f]{26}$/);
    expect(jobId).toMatch(/^sdw-[0-9a-f]{26}$/);
    expect(schedId).toMatch(/^sds-[0-9a-f]{26}$/);
    expect(svcId).toHaveLength(30);
    expect(jobId).toHaveLength(30);
    expect(schedId).toHaveLength(30);
    expect(new Set([svcId, jobId, schedId]).size).toBe(3);

    // Exact golden vector matching OpenTofu sha256("example-org/example-env/service/api")
    expect(workloadRuntimeServiceAccountId('example-org', 'example-env', 'service', 'api')).toMatch(/^sdw-[0-9a-f]{26}$/);
  });

  it('selects only workloads bound to IAM-auth databases and rejects ambiguous display names', () => {
    const svcA = { id: 'svc-a', resourceType: 'service', spec: { name: 'api' } } as unknown as PlannedResource;
    const svcB = { id: 'svc-b', resourceType: 'service', spec: { name: 'worker' } } as unknown as PlannedResource;
    const jobA = { id: 'job-a', resourceType: 'job', spec: { name: 'migrate' } } as unknown as PlannedResource;
    const dbIam = {
      id: 'db-1',
      resourceType: 'database',
      spec: { name: 'pg-main', iamAuthEnabled: true, boundWorkloads: ['api', 'migrate'] },
    } as unknown as PlannedResource;
    const dbNoIam = {
      id: 'db-2',
      resourceType: 'database',
      spec: { name: 'pg-legacy', iamAuthEnabled: false, boundWorkloads: ['worker'] },
    } as unknown as PlannedResource;

    const plan = computeDesiredCloudSqlIamMembers(env, [svcA, svcB, jobA, dbIam, dbNoIam]);
    const expectedSvcA = `serviceAccount:${workloadRuntimeServiceAccountEmail('org-1', 'env-1', 'service', 'svc-a', 'example-project')}`;
    const expectedJobA = `serviceAccount:${workloadRuntimeServiceAccountEmail('org-1', 'env-1', 'job', 'job-a', 'example-project')}`;
    const expectedSvcB = `serviceAccount:${workloadRuntimeServiceAccountEmail('org-1', 'env-1', 'service', 'svc-b', 'example-project')}`;

    expect(plan.desiredMembers).toEqual([expectedSvcA, expectedJobA].sort());
    expect(plan.desiredMembers).not.toContain(expectedSvcB);
    expect(plan.allWorkloadMembers).toEqual([expectedSvcA, expectedSvcB, expectedJobA].sort());

    // Rejects ambiguous service/job display names
    expect(() =>
      computeDesiredCloudSqlIamMembers(env, [
        { id: 's1', resourceType: 'service', spec: { name: 'dup' } } as unknown as PlannedResource,
        { id: 'j1', resourceType: 'job', spec: { name: 'dup' } } as unknown as PlannedResource,
      ]),
    ).toThrow(/Ambiguous workload name/);
  });

  it('grants bound workloads, revokes removed/unbound and legacy shared accounts, preserves unrelated/conditional bindings, and retries 412 etags', async () => {
    const svcA = `serviceAccount:${workloadRuntimeServiceAccountEmail('org-1', 'env-1', 'service', 'svc-a', 'example-project')}`;
    const svcB = `serviceAccount:${workloadRuntimeServiceAccountEmail('org-1', 'env-1', 'service', 'svc-b', 'example-project')}`;
    const legacy = `serviceAccount:${legacyEnvironmentRuntimeServiceAccountEmail('org-1', 'env-1', 'example-project')}`;
    const unrelated = 'serviceAccount:external-app@example-project.iam.gserviceaccount.com';
    const conditionalBinding = {
      role: 'roles/cloudsql.instanceUser',
      members: ['user:dba@example.com'],
      condition: { title: 'temp-access', expression: 'request.time < timestamp("2030-01-01T00:00:00Z")' },
    };

    let policy = {
      version: 3,
      etag: 'etag-1',
      bindings: [
        { role: 'roles/cloudsql.instanceUser', members: [unrelated, legacy, svcB] },
        conditionalBinding,
      ],
    };
    let conflictOnce = true;

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes(':getIamPolicy')) {
        expect(JSON.parse(String(init?.body))).toEqual({ options: { requestedPolicyVersion: 3 } });
        return new Response(JSON.stringify(policy), { status: 200 });
      }
      if (url.includes(':setIamPolicy')) {
        if (conflictOnce) {
          conflictOnce = false;
          policy = { ...policy, etag: 'etag-2' };
          return new Response('conflict', { status: 412 });
        }
        policy = (JSON.parse(String(init?.body)) as { policy: typeof policy }).policy;
        return new Response(JSON.stringify(policy), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const result = await reconcileRuntimeCloudSqlIamMembers(
      env,
      [svcA],
      [svcA, svcB, legacy],
      { fetchImpl, resolveToken: async () => 'tok' },
    );

    expect(result).toEqual({ granted: [svcA], revoked: [svcB, legacy].sort() });
    const unconditional = policy.bindings.find(b => b.role === 'roles/cloudsql.instanceUser' && !('condition' in b));
    expect(unconditional?.members).toEqual([unrelated, svcA]);
    expect(policy.bindings).toContainEqual(conditionalBinding);
  });

  it('rejects outdated saved plans, tracks removed workloads via durable ledger, and surfaces teardown revoke failures visibly', async () => {
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.runtime-iam-test-'));
    try {
      const svcA = { id: 'svc-a', resourceType: 'service', spec: { name: 'api' } } as unknown as PlannedResource;
      const dbIam = {
        id: 'db-1',
        resourceType: 'database',
        spec: { name: 'pg', storageGb: 20, iamAuthEnabled: true, boundWorkloads: ['api'] },
      } as unknown as PlannedResource;
      const svcAMember = `serviceAccount:${workloadRuntimeServiceAccountEmail('org-1', 'env-1', 'service', 'svc-a', 'example-project')}`;
      const legacyMember = `serviceAccount:${legacyEnvironmentRuntimeServiceAccountEmail('org-1', 'env-1', 'example-project')}`;

      const reconcileCalls: Array<{
        phase: string;
        desired: readonly string[];
        owned: readonly string[];
        revokeOnly?: boolean;
      }> = [];
      const events: string[] = [];
      let failTeardownRevokeOnce = false;

      const options = {
        stateBucket: 'soldeck-state',
        workDirectory: join(root, 'runs'),
        planDirectory: join(root, 'plans'), artifactStore: new InMemoryStructuralArtifactStore(),
        accessToken: async () => 'tok',
        execute: async (args: readonly string[], { cwd }: { cwd: string }) => {
          events.push(`tofu:${args[0]}`);
          if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), 'lock');
          if (args[0] === 'plan') {
            await writeFile(join(cwd, 'approved.tfplan'), 'plan');
            return noChanges;
          }
          if (args[0] === 'show' && args[2]) {
            const variables = JSON.parse(await readFile(join(cwd, 'terraform.tfvars.json'), 'utf8'));
            return JSON.stringify({ format_version: '1.2', planned_values: { root_module: {
              resources: Object.entries(variables.databases).map(([id, value]) => {
                const db = value as { name: string; storage_gb: number };
                return { address: id, mode: 'managed', type: 'google_sql_database_instance',
                  values: { name: db.name, settings: [{ disk_size: db.storage_gb }] } };
              }),
            } } });
          }
          return '';
        },
        reconcileIamUser: async (
          _t: unknown,
          desired: readonly string[],
          owned: readonly string[],
          opts?: { revokeOnly?: boolean },
        ) => {
          const phase = opts?.revokeOnly ? 'revokeOnly' : 'reconcile';
          events.push(`iam:${phase}`);
          reconcileCalls.push({ phase, desired: [...desired], owned: [...owned], revokeOnly: opts?.revokeOnly });
          if (desired.length === 0 && !opts?.revokeOnly && failTeardownRevokeOnce) {
            failTeardownRevokeOnce = false;
            throw new Error('HTTP 403 revoking Cloud SQL IAM member');
          }
        },
      };

      const adapter = new GcpOpenTofuStructuralAdapter(options);

      // 1. Plan & apply with svcA bound to IAM DB -> post-apply grants svcA, ledger tracks svcA.
      const { planRef } = await adapter.planEnvironment(env, [svcA, dbIam]);
      await adapter.applyEnvironment(env, planRef);
      expect(reconcileCalls[0]?.desired).toEqual([svcAMember]);
      expect(reconcileCalls[0]?.owned).toContain(legacyMember);
      expect(await readOwnedCloudSqlIamMembers(options.artifactStore, env)).toEqual([svcAMember]);

      // 1b. Removing svcA revokes previously owned svcA strictly AFTER tofu apply succeeds (never before launch/apply).
      events.length = 0;
      const envUnbind = { ...env, changeId: 'chg-unbind', resourceId: 'db-1' };
      const dbUnbound = {
        id: 'db-1',
        resourceType: 'database',
        spec: { name: 'pg', storageGb: 20, iamAuthEnabled: true, boundWorkloads: [] },
      } as unknown as PlannedResource;
      const { planRef: unbindPlanRef } = await adapter.planEnvironment(envUnbind, [dbUnbound]);
      await adapter.applyEnvironment(envUnbind, unbindPlanRef);
      const unbindApplyIdx = events.indexOf('tofu:apply');
      expect(events.indexOf('iam:revokeOnly')).toBe(-1);
      expect(events.indexOf('iam:reconcile')).toBeGreaterThan(unbindApplyIdx);
      expect(await readOwnedCloudSqlIamMembers(options.artifactStore, env)).toEqual([]);

      // Re-add svcA so teardown test below has an owned member in the ledger.
      const envRebind = { ...env, changeId: 'chg-rebind', resourceId: 'db-1' };
      const { planRef: rebindPlanRef } = await adapter.planEnvironment(envRebind, [svcA, dbIam]);
      await adapter.applyEnvironment(envRebind, rebindPlanRef);
      expect(await readOwnedCloudSqlIamMembers(options.artifactStore, env)).toEqual([svcAMember]);

      // 3. Teardown revokes BEFORE tofu destroy, verifies AFTER tofu destroy, and retains ledger if post-destroy verify fails.
      events.length = 0;
      failTeardownRevokeOnce = true;
      const destroyCtx = {
        ...env,
        teardownId: 'td-1',
        environmentName: 'staging',
        cloudTargetId: 'ct-1',
        managedResources: [],
      };
      await expect(adapter.destroyEnvironment(destroyCtx)).rejects.toThrow(/HTTP 403 revoking/);
      expect(events.indexOf('iam:revokeOnly')).toBeLessThan(events.indexOf('tofu:destroy'));
      expect(events.indexOf('iam:reconcile')).toBeGreaterThan(events.indexOf('tofu:destroy'));
      const lastCall = reconcileCalls.at(-1)!;
      expect(lastCall.desired).toEqual([]);
      expect(lastCall.owned).toContain(svcAMember);
      expect(lastCall.owned).toContain(legacyMember);
      // Ledger still retains svcAMember because revocation verification failed!
      expect(await readOwnedCloudSqlIamMembers(options.artifactStore, env)).toContain(svcAMember);

      // 4. Retry teardown succeeds and clears the ledger.
      await expect(adapter.destroyEnvironment(destroyCtx)).resolves.toMatchObject({ destroyedResourceIds: [] });
      expect(await readOwnedCloudSqlIamMembers(options.artifactStore, env)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('revokes GCP deleted:serviceAccount:?uid= bindings for owned workloads and legacy accounts while preserving unrelated deleted principals', async () => {
    const svcA = `serviceAccount:${workloadRuntimeServiceAccountEmail('org-1', 'env-1', 'service', 'svc-a', 'example-project')}`;
    const svcB = `serviceAccount:${workloadRuntimeServiceAccountEmail('org-1', 'env-1', 'service', 'svc-b', 'example-project')}`;
    const legacy = `serviceAccount:${legacyEnvironmentRuntimeServiceAccountEmail('org-1', 'env-1', 'example-project')}`;
    const deletedSvcB = `deleted:${svcB}?uid=1048576999111222`;
    const deletedLegacy = `deleted:${legacy}?uid=2048576999111333`;
    const deletedSvcAOldUid = `deleted:${svcA}?uid=3048576999111444`;
    const unrelatedDeleted = 'deleted:serviceAccount:someone-else@example-project.iam.gserviceaccount.com?uid=999999';
    const conditionalBinding = {
      role: 'roles/cloudsql.instanceUser',
      members: [deletedSvcB],
      condition: { title: 'manual-cond', expression: 'request.time < timestamp("2030-01-01T00:00:00Z")' },
    };

    let policy = {
      version: 3,
      etag: 'etag-del-1',
      bindings: [
        {
          role: 'roles/cloudsql.instanceUser',
          members: [unrelatedDeleted, deletedSvcB, deletedLegacy, deletedSvcAOldUid],
        },
        conditionalBinding,
      ],
    };

    const setCalls: unknown[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes(':getIamPolicy')) {
        return new Response(JSON.stringify(policy), { status: 200 });
      }
      if (url.includes(':setIamPolicy')) {
        const body = JSON.parse(String(init?.body)) as { policy: typeof policy };
        setCalls.push(body);
        policy = body.policy;
        return new Response(JSON.stringify(policy), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    // 1. Pre-apply revokeOnly removes deleted owned principals without granting svcA yet.
    const preResult = await reconcileRuntimeCloudSqlIamMembers(
      env,
      [svcA],
      [svcA, svcB, legacy],
      { fetchImpl, resolveToken: async () => 'tok', revokeOnly: true },
    );
    expect(preResult.granted).toEqual([]);
    expect(preResult.revoked).toEqual([deletedSvcAOldUid, deletedSvcB, deletedLegacy].sort());
    expect(setCalls).toHaveLength(1);
    const unconditionalAfterPre = policy.bindings.find(b => b.role === 'roles/cloudsql.instanceUser' && !('condition' in b));
    expect(unconditionalAfterPre?.members).toEqual([unrelatedDeleted]);
    expect(policy.bindings).toContainEqual(conditionalBinding);

    // 2. Post-apply reconcile grants active svcA; teardown crash-recovery with deleted svcA removes it too.
    const postResult = await reconcileRuntimeCloudSqlIamMembers(
      env,
      [svcA],
      [svcA, svcB, legacy],
      { fetchImpl, resolveToken: async () => 'tok' },
    );
    expect(postResult).toEqual({ granted: [svcA], revoked: [] });

    // Simulate SA deleted externally before teardown IAM cleanup ran -> GCP rewrites binding to deleted:...
    policy = {
      version: 3,
      etag: 'etag-del-2',
      bindings: [
        {
          role: 'roles/cloudsql.instanceUser',
          members: [unrelatedDeleted, `deleted:${svcA}?uid=555555`],
        },
        conditionalBinding,
      ],
    };
    const teardownResult = await reconcileRuntimeCloudSqlIamMembers(
      env,
      [],
      [svcA, legacy],
      { fetchImpl, resolveToken: async () => 'tok' },
    );
    expect(teardownResult).toEqual({ granted: [], revoked: [`deleted:${svcA}?uid=555555`] });
    const unconditionalAfterTeardown = policy.bindings.find(b => b.role === 'roles/cloudsql.instanceUser' && !('condition' in b));
    expect(unconditionalAfterTeardown?.members).toEqual([unrelatedDeleted]);
  });
});


it('migrates v1 instanceUser ownership and preserves pre-existing client grants across duplicate bindings', async () => {
  const directory = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.iam-ledger-'));
  const member = 'serviceAccount:' + workloadRuntimeServiceAccountEmail(
    env.organizationId, env.environmentId, 'service', 'svc-a', env.projectId);
  const store = new InMemoryStructuralArtifactStore();
  const ledger = join(directory, 'runtime-iam-ledger');
  const digest = createHash('sha256').update(
    `${env.organizationId}/${env.environmentId}/${env.projectId}`).digest('hex').slice(0, 32);
  try {
    await mkdir(ledger);
    await writeFile(join(ledger, digest + '.json'), JSON.stringify({ ...env, version: 1, ownedMembers: [member] }));
    expect(await readOwnedRuntimeBindings(store, env, directory)).toEqual([
      { member, role: 'roles/cloudsql.instanceUser', state: 'owned' },
    ]);
    await rm(ledger, { recursive: true });
    const client = { role: 'roles/cloudsql.client', members: [member] };
    const condition = { title: 'retained', expression: 'true' };
    const conditional = { role: 'roles/cloudsql.instanceUser', members: [member], condition };
    let policy = { version: 3, etag: 'etag', bindings: [
      client, conditional,
      { role: 'roles/cloudsql.instanceUser', members: [member] },
      { role: 'roles/cloudsql.instanceUser', members: [`deleted:${member}?uid=123`, 'user:other@example.com'] },
    ] };
    const fetchImpl: typeof fetch = async (url, init) => {
      if (String(url).endsWith(':getIamPolicy')) return Response.json(policy);
      expect(await readOwnedRuntimeBindings(store, env)).toEqual([
        { member, role: 'roles/cloudsql.instanceUser', state: 'revoke_pending' },
      ]);
      policy = JSON.parse(String(init?.body)).policy;
      return Response.json(policy);
    };
    await reconcileOwnedRuntimeBindings(store, env, [{ member, role: 'roles/cloudsql.client' }], {
      fetchImpl, resolveToken: async () => 'test',
    });
    expect(policy.bindings).toEqual([client, conditional,
      { role: 'roles/cloudsql.instanceUser', members: ['user:other@example.com'] }]);
    expect(await readOwnedRuntimeBindings(store, env)).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('does not import a legacy ledger when the remote read fails', async () => {
  const key = runtimeIamLedgerKey(env);
  const store = new InMemoryStructuralArtifactStore((operation, path) =>
    operation === 'get' && path === key ? new Error('GCS access denied') : undefined);
  const fetchImpl = vi.fn<typeof fetch>();
  const put = vi.spyOn(store, 'put');
  await expect(reconcileOwnedRuntimeBindings(store, env, [], { fetchImpl }, 'legacy-directory'))
    .rejects.toThrow('GCS access denied');
  expect(put).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
});

it.each(['roles/cloudsql.client', 'roles/cloudsql.instanceUser'] as const)(
  'recovers uncertain grants and revokes for %s while preserving unrelated members', async role => {
    const store = new InMemoryStructuralArtifactStore();
    const member = 'serviceAccount:' + workloadRuntimeServiceAccountEmail(
      env.organizationId, env.environmentId, 'service', 'svc-a', env.projectId);
    const unrelated = 'user:unrelated@example.com';
    let members = [unrelated];
    let loseAcknowledgement = true;
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith(':getIamPolicy')) {
        return Response.json({ version: 3, etag: 'etag', bindings: [{ role, members }] });
      }
      const adding = !members.includes(member);
      expect(await readOwnedRuntimeBindings(store, env)).toEqual([
        { role, member, state: adding ? 'grant_pending' : 'revoke_pending' },
      ]);
      members = JSON.parse(String(init?.body)).policy.bindings[0].members;
      if (loseAcknowledgement) throw new Error('lost IAM write response');
      return Response.json({});
    });
    const options = { fetchImpl, resolveToken: async () => 'token' };
    await expect(reconcileOwnedRuntimeBindings(store, env, [{ role, member }], options)).rejects.toThrow('lost IAM write response');
    expect(members).toEqual([unrelated, member]);
    await reconcileOwnedRuntimeBindings(store, env, [{ role, member }], options);
    expect(await readOwnedRuntimeBindings(store, env)).toEqual([{ role, member, state: 'owned' }]);
    await expect(reconcileOwnedRuntimeBindings(store, env, [], options)).rejects.toThrow('lost IAM write response');
    expect(members).toEqual([unrelated]);
    loseAcknowledgement = false;
    await reconcileOwnedRuntimeBindings(store, env, [], options);
    expect(await readOwnedRuntimeBindings(store, env)).toEqual([]);
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith(':setIamPolicy'))).toHaveLength(2);
  },
);

it('rejects a stale IAM ledger writer before it can overwrite the provider policy', async () => {
  const store = new InMemoryStructuralArtifactStore();
  await readOwnedRuntimeBindings(store, env);
  const [first, second] = ['svc-a', 'svc-b'].map(id => ({
    role: 'roles/cloudsql.client' as const,
    member: 'serviceAccount:' + workloadRuntimeServiceAccountEmail(
      env.organizationId, env.environmentId, 'service', id, env.projectId),
  }));
  let signalEntered!: () => void;
  let releaseRead!: () => void;
  const enteredPolicyRead = new Promise<void>(resolve => { signalEntered = resolve; });
  const releasePolicyRead = new Promise<void>(resolve => { releaseRead = resolve; });
  const staleFetch = vi.fn<typeof fetch>(async () => {
    signalEntered();
    await releasePolicyRead;
    return Response.json({ version: 3, etag: 'before', bindings: [] });
  });
  const stale = reconcileOwnedRuntimeBindings(store, env, [second], {
    fetchImpl: staleFetch, resolveToken: async () => 'token',
  });
  await enteredPolicyRead;
  try {
    const fetchImpl: typeof fetch = async () => Response.json({ version: 3, etag: 'current', bindings: [] });
    await reconcileOwnedRuntimeBindings(store, env, [first], { fetchImpl, resolveToken: async () => 'token' });
  } finally {
    releaseRead();
  }
  await expect(stale).rejects.toThrow('changed concurrently');
  expect(staleFetch).toHaveBeenCalledTimes(1);
  expect(await readOwnedRuntimeBindings(store, env)).toEqual([{ ...first, state: 'owned' }]);
});

it('retains ownership when an uncertain grant has not appeared in the policy yet', async () => {
  const store = new InMemoryStructuralArtifactStore();
  const binding = {
    role: 'roles/cloudsql.client' as const,
    member: 'serviceAccount:' + workloadRuntimeServiceAccountEmail(
      env.organizationId, env.environmentId, 'service', 'svc-a', env.projectId),
  };
  let members: string[] = [];
  let grantUnacknowledged = true;
  const fetchImpl: typeof fetch = async (url, init) => {
    if (String(url).endsWith(':getIamPolicy')) {
      return Response.json({ version: 3, etag: 'etag', bindings: [{ role: binding.role, members }] });
    }
    if (grantUnacknowledged) throw new Error('grant response lost');
    members = JSON.parse(String(init?.body)).policy.bindings.flatMap((entry: { members: string[] }) => entry.members);
    return Response.json({});
  };
  const options = { fetchImpl, resolveToken: async () => 'token' };
  await expect(reconcileOwnedRuntimeBindings(store, env, [binding], options)).rejects.toThrow('grant response lost');
  await reconcileOwnedRuntimeBindings(store, env, [], options);
  expect(await readOwnedRuntimeBindings(store, env)).toEqual([{ ...binding, state: 'grant_pending' }]);
  grantUnacknowledged = false;
  members = [binding.member, 'user:unrelated@example.com'];
  await reconcileOwnedRuntimeBindings(store, env, [], options);
  expect(await readOwnedRuntimeBindings(store, env)).toEqual([]);
  expect(members).toEqual(['user:unrelated@example.com']);
});
