import { describe, expect, it } from 'vitest';
import { TeardownNetworkDelayError } from '../packages/core/src/audit-teardown';
import { mapTofuCommandError, teardownNetworkDelay } from '../apps/worker/src/tofu-command';
import { OpenTofuCommandError } from '../apps/worker/src/structural-transient-retry';

// What Google answered in a real project when a teardown applied its saved destroy plan right after
// deleting a service that used Direct VPC egress (project and numbers replaced). Cloud Run keeps the
// address in the subnet for one to two hours after the service is gone.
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
