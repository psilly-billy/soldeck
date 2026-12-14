/**
 * Opt-in Live GCP Smoke Test Suite (excluded from default CI / `pnpm test`).
 *
 * Runs as the signed-in Google account (Application Default Credentials) and exercises
 * External Resource discovery, Cloud Target billable audit, and post-teardown cleanup
 * verification against a dedicated throwaway GCP project.
 *
 * Prerequisites:
 *   1. Sign in with Google (Soldeck's start page, or Application Default Credentials) as an
 *      account with access to the throwaway project. Nothing is set up in the project first.
 *   2. Run:
 *        SOLDECK_LIVE_SMOKE_PROJECT_ID=<throwaway-project-id> \
 *        SOLDECK_LIVE_SMOKE_REGION=europe-west1 \
 *        pnpm exec vitest run --config vitest.live.config.ts tests/smoke/live-gcp.smoke.test.ts
 */
import { describe, expect, test } from 'vitest';
import { GcpCloudAuditAdapter } from '../../packages/gcp/src/gcp-cloud-audit-adapter';
import { GcpExternalResourceDiscoveryAdapter } from '../../packages/gcp/src/gcp-discovery-adapter';
import { GcpUserTokenProvider } from '../../packages/gcp/src/gcp-token-provider';
import { SOLDECK_MANAGED_BY_LABEL, SOLDECK_MANAGED_BY_VALUE } from '../../packages/gcp/src/gcp-resource-shapes';
import type { CloudTarget } from '../../packages/core/src/index';

const liveProjectId = process.env.SOLDECK_LIVE_SMOKE_PROJECT_ID;
const liveRegion = process.env.SOLDECK_LIVE_SMOKE_REGION ?? 'europe-west1';
const liveSmokeEnvId = process.env.SOLDECK_LIVE_SMOKE_ENV_ID ?? 'smoke-ephemeral-env';

describe.skipIf(!liveProjectId)('Live GCP Smoke Suite (opt-in)', () => {
  const tokenProvider = new GcpUserTokenProvider();
  const discoveryAdapter = new GcpExternalResourceDiscoveryAdapter({}, tokenProvider);
  const auditAdapter = new GcpCloudAuditAdapter({}, tokenProvider);

  const target: CloudTarget = {
    id: 'live-smoke-target',
    organizationId: 'live-smoke-org',
    projectId: liveProjectId ?? '',
    displayName: 'Live Smoke Target',
    defaultRegion: liveRegion,
    status: 'healthy',
    diagnostics: [],
  };

  test('gets an access token for the signed-in Google account without static JSON keys', async () => {
    const token = await tokenProvider.getAccessToken(target.projectId);
    expect(typeof token).toBe('string');
    expect(token.length).toBeGreaterThan(20);
  }, 30_000);

  test('discovers External Resources and excludes managed-by=soldeck resources', async () => {
    const { resources: discovered } = await discoveryAdapter.discoverExternalResources(target);
    expect(Array.isArray(discovered)).toBe(true);
    for (const resource of discovered) {
      const labels = (resource.metadata.labels ?? {}) as Record<string, string>;
      expect(labels[SOLDECK_MANAGED_BY_LABEL]).not.toBe(SOLDECK_MANAGED_BY_VALUE);
    }
  }, 30_000);

  test('runs Cloud Target billable resource audit', async () => {
    const items = await auditAdapter.auditCloudTarget({
      organizationId: target.organizationId,
      cloudTargetId: target.id,
      projectId: target.projectId,
      defaultRegion: target.defaultRegion,
      managedResources: [],
      externalResources: [],
    });
    expect(Array.isArray(items)).toBe(true);
  }, 30_000);

  test('verifies post-teardown cleanup leaves zero remaining billable resources for smoke Environment', async () => {
    const remaining = await auditAdapter.auditEnvironmentPostTeardown({
      organizationId: target.organizationId,
      environmentId: liveSmokeEnvId,
      environmentName: 'smoke',
      cloudTargetId: target.id,
      projectId: target.projectId,
      region: target.defaultRegion,
      destroyedResources: [],
    });
    const remainingBillable = remaining.filter(item => item.billable);
    expect(remainingBillable).toEqual([]);
  }, 30_000);
});
