// A takeover previewed before the project had a records bucket has no saved plan: it is planned when
// it is confirmed. That plan is applied only when it imports exactly the previewed service and
// changes nothing; any other plan stops the takeover before OpenTofu applies anything.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OwnershipChange } from '../packages/core/src/resource-adoption';
import { adoptedServiceAddress, adoptedServiceProviderId } from '../apps/worker/src/adoption-plan';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(), readCloudRunService: vi.fn(),
}));
vi.mock('node:child_process', () => ({ execFile: mocks.execFile, spawnSync: vi.fn() }));
vi.mock('../packages/gcp/src/gcp-user-credentials', () => ({
  getUserAccessToken: async () => 'example-token',
  describeCredentials: async () => ({ source: 'gcloud_file', path: '/example/adc.json', fileType: 'authorized_user', quotaProject: null }),
}));
vi.mock('../apps/worker/src/gcp-adoption-reader', () => ({ readCloudRunService: mocks.readCloudRunService, describeLiveService: vi.fn() }));

import { GcpResourceAdoptionAdapter } from '../apps/worker/src/resource-adoption-adapter';

const identity = { projectId: 'example-project', region: 'us-central1', nativeName: 'web' };
const change: OwnershipChange = {
  id: 'change-adopt-1', organizationId: 'org-1', cloudTargetId: 'target-1', environmentId: 'env-1',
  externalResourceId: 'ext-1', managedResourceId: 'res-1', action: 'adopt', status: 'executing', identity,
  createdAt: '2026-01-01T00:00:00.000Z',
  preview: null, previewDigest: null, expiresAt: null, completedAt: null, errorMessage: null,
};
const importPlan = (actions: string[]) => JSON.stringify({
  format_version: '1.2',
  resource_changes: [{
    address: adoptedServiceAddress, mode: 'managed', type: 'google_cloud_run_v2_service',
    provider_name: 'registry.opentofu.org/hashicorp/google',
    change: {
      actions, importing: { id: adoptedServiceProviderId(identity) },
      after: { project: identity.projectId, location: identity.region, name: identity.nativeName },
    },
  }],
});

let shown = importPlan(['no-op']);
const commands = () => mocks.execFile.mock.calls.map(call => (call[1] as string[])[0]);

beforeEach(() => {
  mocks.execFile.mockReset();
  mocks.readCloudRunService.mockResolvedValue({ identityVerified: true, fingerprint: 'fp-previewed' });
  type Callback = (error: Error | null, stdout?: string, stderr?: string) => void;
  mocks.execFile.mockImplementation((_file: string, args: string[], options: { cwd: string }, callback: Callback) => {
    if (args[0] === 'plan') writeFileSync(join(options.cwd, 'adopt.tfplan'), 'binary-plan');
    callback(null, args[0] === 'show' ? shown : '', '');
    return { pid: undefined, kill: vi.fn() };
  });
});

describe('a takeover confirmed without a saved plan', () => {
  const snapshot = { fingerprint: 'fp-previewed', stateVersion: null, bundleDigest: null };

  it('is not applied when the plan made at confirm would change the service', async () => {
    shown = importPlan(['update']);
    const adapter = new GcpResourceAdoptionAdapter('soldeck-state', new InMemoryStructuralArtifactStore());
    await expect(adapter.mutate(change, snapshot)).rejects.toThrow('exactly one Cloud Run service import and no other actions');
    expect(commands()).toEqual(['init', 'plan', 'show']);
  });

  it('applies the plan made at confirm when it only imports the service', async () => {
    shown = importPlan(['no-op']);
    const adapter = new GcpResourceAdoptionAdapter('soldeck-state', new InMemoryStructuralArtifactStore());
    await adapter.mutate(change, snapshot);
    expect(commands()).toEqual(['init', 'plan', 'show', 'apply']);
  });
});
