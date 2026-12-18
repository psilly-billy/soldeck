import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { TeardownNetworkDelayError, type EnvironmentDestroyContext } from '../packages/core/src/audit-teardown';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { artifactJson, readArtifact } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import { mapTofuCommandError, teardownNetworkDelay } from '../apps/worker/src/tofu-command';
import { OpenTofuCommandError } from '../apps/worker/src/structural-transient-retry';

// What Google answered in a real project when a teardown applied its saved destroy plan right after
// deleting a service that used Direct VPC egress (a live capture; project and numbers replaced).
// Google documents the wait: "After you delete or move your Cloud Run resources, wait 1-2 hours for
// Cloud Run to release the IP addresses before you delete the subnet"
// (https://cloud.google.com/run/docs/configuring/vpc-direct-vpc, Troubleshooting, "Cannot delete subnet").
const realSubnetRefusal = 'Error: Error when reading or editing Subnetwork: googleapi: Error 400: The subnetwork resource '
  + "'projects/example-project/regions/europe-west1/subnetworks/soldeck-0123456789abcdef0123' is already being used by "
  + "'projects/example-project/regions/europe-west1/addresses/serverless-ipv4-cloudrun-1234567890123456789', resourceInUseByAnotherResource";

const failed = (stderr: string) => Object.assign(new Error('CLI failed'), { code: 1, stderr, stdout: '' });

describe('a teardown that waits for Google to release network pieces', () => {
  it('is said plainly when the saved destroy plan is applied (tofu apply), not only for tofu destroy', () => {
    const applied = mapTofuCommandError(['apply', '-input=false', '-lock-timeout=60s', 'after-sql-delete.tfplan'], failed(realSubnetRefusal));
    // A plain apply keeps its own error: a normal change is not a teardown.
    expect(applied).toBeInstanceOf(OpenTofuCommandError);
    const delay = teardownNetworkDelay(applied);
    expect(delay).toBeInstanceOf(TeardownNetworkDelayError);
    expect(delay!.message).toContain('Environment teardown is incomplete');
    expect(delay!.message).toContain('one to two hours');
    expect(delay!.message).not.toContain('googleapi');
    expect(delay!.cause).toBe(applied);
  });

  it('leaves every other failure as it is', () => {
    expect(teardownNetworkDelay(mapTofuCommandError(['apply', 'plan.tfplan'], failed('Error: Permission denied on the subnetwork.')))).toBeNull();
    expect(teardownNetworkDelay(new Error(realSubnetRefusal))).toBeNull();
  });

  it('is still said for tofu destroy', () => {
    expect(mapTofuCommandError(['destroy', '-auto-approve'], failed(realSubnetRefusal))).toBeInstanceOf(TeardownNetworkDelayError);
  });

  it('is used where the destroy runner applies its saved plan', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(new URL('../apps/worker/src/opentofu-destroy-runner.ts', import.meta.url), 'utf8');
    const applyStep = source.slice(source.indexOf('private async applyDestroyPlan'), source.indexOf('async releaseRecordsLock'));
    expect(applyStep).toMatch(/teardownNetworkDelay\(caught\)/);
  });
});

describe('a teardown that finishes by itself once Google releases the network', () => {
  const service = {
    address: 'google_cloud_run_v2_service.services["api"]', type: 'google_cloud_run_v2_service', mode: 'managed',
    change: { actions: ['delete'], before: { id: 'service-1', name: 'api' } },
  };
  const subnet = {
    address: 'google_compute_subnetwork.private[0]', type: 'google_compute_subnetwork', mode: 'managed',
    change: { actions: ['delete'], before: { id: 'subnet-1', name: 'soldeck-env' } },
  };
  const network = {
    address: 'google_compute_network.private[0]', type: 'google_compute_network', mode: 'managed',
    change: { actions: ['delete'], before: { id: 'network-1', name: 'soldeck-env' } },
  };
  const stored = (change: typeof subnet) => ({ mode: 'managed', type: change.type, name: 'private',
    instances: [{ index_key: 0, attributes: change.change.before }] });
  const view = (changes: unknown[]) => JSON.stringify({ format_version: '1.2', planned_values: { root_module: { resources: [] } },
    resource_changes: changes, prior_state: { values: { root_module: { resources: [] } } } });
  const context: EnvironmentDestroyContext = {
    teardownId: '00000000-0000-4000-8000-000000000002', organizationId: 'org-1', environmentId: 'env-1',
    environmentName: 'dev', cloudTargetId: 'target-1', projectId: 'example-project', region: 'europe-west1',
    managedResources: [{ id: 'api', resourceType: 'service', name: 'api', spec: { name: 'api' } }],
  };

  /** Fake OpenTofu: the approved destroy stops on Google's hold, leaving `left`; Google lets go after `held` more tries. */
  async function fixture(left: (typeof subnet)[], held: number) {
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.network-finish-test-'));
    const store = new InMemoryStructuralArtifactStore();
    const backendState = 'soldeck/org-1/env-1/default.tfstate';
    let serial = 0;
    let remaining: (typeof subnet)[] = [service, subnet, network];
    const tries: string[] = [];
    const writeState = async (resources: (typeof subnet)[]) => {
      const previous = await readArtifact(store, backendState);
      await store.put(backendState, artifactJson({ version: 4, lineage: 'lineage', serial: ++serial, resources: resources.map(stored) }),
        previous?.generation ?? '0');
    };
    const refusal = () => new OpenTofuCommandError(`OpenTofu apply failed: ${realSubnetRefusal}`, realSubnetRefusal);
    const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
      if (args[0] === 'init') { await writeFile(join(cwd, '.terraform.lock.hcl'), 'lock'); return ''; }
      if (args[0] === 'plan') { await writeFile(join(cwd, args.find(arg => arg.startsWith('-out='))!.slice(5)), 'binary plan'); return ''; }
      if (args[0] === 'show') return args[2] ? view(remaining) : JSON.stringify({ format_version: '1.2', values: { root_module: { resources: [] } } });
      if (args[0] === 'apply') {
        tries.push(args.at(-1)!);
        if (args.at(-1) === 'approved.tfplan' || held-- > 0) {
          remaining = left;
          await writeState(left);
          throw refusal();
        }
        remaining = [];
        await writeState([]);
      }
      return '';
    });
    const adapter = new GcpOpenTofuStructuralAdapter({
      stateBucket: 'state', artifactStore: store, workDirectory: root, execute, accessToken: async () => 'token',
      reconcileRuntimeIam: async () => {}, sleep: async () => {},
    });
    return { adapter, tries, root };
  }

  it('deletes only the network the approved teardown named, as Google lets go of it, then checks the teardown', async () => {
    const { adapter, tries, root } = await fixture([subnet, network], 1);
    try {
      const plan = await adapter.planEnvironmentDestroy(context);
      const stopped = await adapter.destroyEnvironment(context, plan).catch(error => error);
      expect(stopped).toBeInstanceOf(TeardownNetworkDelayError);
      expect(stopped).toMatchObject({ serverlessAddress: true, finishable: true });
      // Google still holds it on the first try: said again, still finishable.
      await expect(adapter.finishEnvironmentDestroy(context, plan)).rejects.toMatchObject({ finishable: true });
      await expect(adapter.finishEnvironmentDestroy(context, plan)).resolves.toEqual({ outcome: 'applied' });
      expect(tries).toEqual(['approved.tfplan', 'finish-destroy.tfplan', 'finish-destroy.tfplan']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('is not finishable when something that costs money is left, and stops when more than the network is left', async () => {
    const { adapter, tries, root } = await fixture([service, subnet, network], 0);
    try {
      const plan = await adapter.planEnvironmentDestroy(context);
      const stopped = await adapter.destroyEnvironment(context, plan).catch(error => error);
      expect(stopped).toBeInstanceOf(TeardownNetworkDelayError);
      expect(stopped.finishable).toBe(false);
      const outcome = await adapter.finishEnvironmentDestroy(context, plan);
      expect(outcome).toMatchObject({ outcome: 'recovery_required' });
      expect((outcome as { reason: string }).reason).toMatch(/no longer only that network \(google_cloud_run_v2_service\.services\["api"\]\)\. Soldeck stopped finishing it by itself and deleted nothing more\./);
      expect(tries).toEqual(['approved.tfplan']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('is not finishable for the private service connection Cloud SQL keeps for days', () => {
    const connection = 'Error: Failed to delete connection; Producer services (e.g. CloudSQL, Cloud Memstore, etc.) are still using this connection.';
    const delay = teardownNetworkDelay(mapTofuCommandError(['apply', 'plan.tfplan'], failed(`${connection}\n${realSubnetRefusal}`)));
    expect(delay).toMatchObject({ serverlessAddress: false, finishable: false });
    expect(teardownNetworkDelay(mapTofuCommandError(['apply', 'plan.tfplan'], failed(realSubnetRefusal)))).toMatchObject({ serverlessAddress: true });
  });
});
