import { describe, expect, it, vi } from 'vitest';
import {
  buildTeardownStateObjectsTarget,
  formatArtifactRegistryDigestRef,
  formatArtifactRegistryPackageRef,
  formatArtifactRegistryTagRef,
  type TeardownArtifactCleanupContext,
} from '../packages/core/src/audit-teardown';
import { GcpCloudAuditAdapter } from '../packages/gcp/src/gcp-cloud-audit-adapter';

const DIGEST_A = 'sha256:' + 'a'.repeat(64);
const DIGEST_B = 'sha256:' + 'b'.repeat(64);
const DIGEST_C = 'sha256:' + 'c'.repeat(64);

function makeAdapter(
  handler: (method: string, url: string, authHeader: string | null) => Response | Promise<Response>,
  extraOptions: { stateBucket?: string } = {},
): { adapter: GcpCloudAuditAdapter; calls: Array<{ method: string; url: string; authHeader: string | null }> } {
  const calls: Array<{ method: string; url: string; authHeader: string | null }> = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const authHeader = new Headers(init?.headers).get('Authorization');
    calls.push({ method, url, authHeader });
    return handler(method, url, authHeader);
  });
  const adapter = new GcpCloudAuditAdapter({
    fetchImpl: fetchImpl as typeof fetch,
    accessToken: 'runtime-token',
    pollIntervalMs: 0,
    maxPollAttempts: 5,
    ...extraOptions,
  });
  return { adapter, calls };
}

function baseContext(overrides: Partial<TeardownArtifactCleanupContext> = {}): TeardownArtifactCleanupContext {
  return {
    organizationId: 'org-1',
    environmentId: 'env-a',
    environmentName: 'dev',
    cloudTargetId: 'ct-1',
    projectId: 'my-proj',
    region: 'us-central1',
    images: [],
    sourceArchives: [],
    referencedImageDigests: [],
    ...overrides,
  };
}

describe('GcpCloudAuditAdapter.cleanupEnvironmentArtifacts', () => {
  it('makes zero HTTP calls when there are no artifacts to clean', async () => {
    const fetchImpl = vi.fn();
    const adapter = new GcpCloudAuditAdapter({
      fetchImpl: fetchImpl as typeof fetch,
      accessToken: 'runtime-token',
    });
    const result = await adapter.cleanupEnvironmentArtifacts(baseContext());
    expect(result).toEqual({ removedCount: 0, leftoverItems: [] });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('deletes exact deployment tags, unreferenced versions (polling LRO), empty packages (polling LRO), and exact archive objects with generation', async () => {
    let versionOpPolls = 0;
    let packageOpPolls = 0;
    const { adapter, calls } = makeAdapter((method, url) => {
      if (method === 'GET' && url.endsWith('/packages/api/tags/dep-1')) {
        return Response.json({
          name: 'projects/12345/locations/us-central1/repositories/soldeck/packages/api/tags/dep-1',
          version: `projects/12345/locations/us-central1/repositories/soldeck/packages/api/versions/${DIGEST_A}`,
        });
      }
      if (method === 'DELETE' && url.endsWith('/packages/api/tags/dep-1')) {
        return Response.json({});
      }
      if (method === 'GET' && url.includes('/packages/api/tags?')) {
        return Response.json({ tags: [] });
      }
      if (method === 'DELETE' && url.endsWith(`/packages/api/versions/${encodeURIComponent(DIGEST_A)}`)) {
        expect(url).not.toContain('force=true');
        return Response.json({
          name: 'projects/12345/locations/us-central1/operations/del-ver-op-1',
          done: false,
        });
      }
      if (method === 'GET' && url.endsWith('/operations/del-ver-op-1')) {
        versionOpPolls += 1;
        return Response.json({
          name: 'projects/12345/locations/us-central1/operations/del-ver-op-1',
          done: versionOpPolls >= 2,
        });
      }
      if (method === 'GET' && url.endsWith('/packages/api/versions?pageSize=1')) {
        return Response.json({ versions: [] });
      }
      if (method === 'DELETE' && url.endsWith('/packages/api')) {
        return Response.json({
          name: 'projects/12345/locations/us-central1/operations/del-pkg-op-1',
          done: false,
        });
      }
      if (method === 'GET' && url.endsWith('/operations/del-pkg-op-1')) {
        packageOpPolls += 1;
        return Response.json({
          name: 'projects/12345/locations/us-central1/operations/del-pkg-op-1',
          done: packageOpPolls >= 2,
        });
      }
      if (
        method === 'DELETE' &&
        url ===
          'https://storage.googleapis.com/storage/v1/b/shared-source-bucket/o/' +
            encodeURIComponent('soldeck-github-app/my-proj/org-1/dep-1/abc-1.tar.gz') +
            '?generation=9001'
      ) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected GCP call: ${method} ${url}`);
    });

    const result = await adapter.cleanupEnvironmentArtifacts(
      baseContext({
        images: [{
          deploymentId: 'dep-1',
          resourceType: 'service',
          projectId: 'my-proj',
          region: 'us-central1',
          repository: 'soldeck',
          packageName: 'api',
          tag: 'dep-1',
          digest: DIGEST_A,
        }],
        sourceArchives: [{
          deploymentId: 'dep-1',
          bucket: 'shared-source-bucket',
          object: 'soldeck-github-app/my-proj/org-1/dep-1/abc-1.tar.gz',
          generation: '9001',
        }],
      }),
    );

    expect(result).toEqual({ removedCount: 4, leftoverItems: [] });
    expect(versionOpPolls).toBe(2);
    expect(packageOpPolls).toBe(2);
    // Exact URLs called: only package "api" from context.images, never any other package or the repository.
    const arUrls = calls.filter(c => c.url.includes('artifactregistry.googleapis.com')).map(c => `${c.method} ${c.url}`);
    expect(arUrls).toEqual([
      'GET https://artifactregistry.googleapis.com/v1/projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/tags/dep-1',
      'DELETE https://artifactregistry.googleapis.com/v1/projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/tags/dep-1',
      `GET https://artifactregistry.googleapis.com/v1/projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/tags?filter=${encodeURIComponent(`version="projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/versions/${DIGEST_A}"`).replace(/%20/g, '+')}&pageSize=20`,
      `DELETE https://artifactregistry.googleapis.com/v1/projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/versions/${encodeURIComponent(DIGEST_A)}`,
      'GET https://artifactregistry.googleapis.com/v1/projects/12345/locations/us-central1/operations/del-ver-op-1',
      'GET https://artifactregistry.googleapis.com/v1/projects/12345/locations/us-central1/operations/del-ver-op-1',
      'GET https://artifactregistry.googleapis.com/v1/projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/versions?pageSize=1',
      'GET https://artifactregistry.googleapis.com/v1/projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/tags?pageSize=1',
      'DELETE https://artifactregistry.googleapis.com/v1/projects/my-proj/locations/us-central1/repositories/soldeck/packages/api',
      'GET https://artifactregistry.googleapis.com/v1/projects/12345/locations/us-central1/operations/del-pkg-op-1',
      'GET https://artifactregistry.googleapis.com/v1/projects/12345/locations/us-central1/operations/del-pkg-op-1',
    ]);
    expect(calls.some(call => call.method === 'DELETE' && call.url.endsWith('/repositories/soldeck'))).toBe(false);
  });

  it('deletes all tags belonging to the torn-down environment before checking remaining tags on a shared digest and deletes the empty package', async () => {
    const remainingTags = new Set(['dep-1', 'dep-2']);
    const deletedVersions: string[] = [];
    const deletedPackages: string[] = [];

    const { adapter } = makeAdapter((method, url) => {
      for (const tag of ['dep-1', 'dep-2']) {
        if (method === 'GET' && url.endsWith(`/packages/api/tags/${tag}`)) {
          return Response.json({
            name: `projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/tags/${tag}`,
            version: `projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/versions/${DIGEST_A}`,
          });
        }
        if (method === 'DELETE' && url.endsWith(`/packages/api/tags/${tag}`)) {
          remainingTags.delete(tag);
          return Response.json({});
        }
      }
      if (method === 'GET' && url.includes('/packages/api/tags?')) {
        return Response.json({
          tags: [...remainingTags].map(tag => ({
            name: `projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/tags/${tag}`,
            version: `projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/versions/${DIGEST_A}`,
          })),
        });
      }
      if (method === 'DELETE' && url.endsWith(`/packages/api/versions/${encodeURIComponent(DIGEST_A)}`)) {
        deletedVersions.push(DIGEST_A);
        return Response.json({ done: true });
      }
      if (method === 'GET' && url.endsWith('/packages/api/versions?pageSize=1')) {
        return Response.json({ versions: [] });
      }
      if (method === 'DELETE' && url.endsWith('/packages/api')) {
        deletedPackages.push('api');
        return Response.json({ done: true });
      }
      throw new Error(`Unexpected GCP call: ${method} ${url}`);
    });

    const result = await adapter.cleanupEnvironmentArtifacts(
      baseContext({
        images: [
          {
            deploymentId: 'dep-1',
            resourceType: 'service',
            projectId: 'my-proj',
            region: 'us-central1',
            repository: 'soldeck',
            packageName: 'api',
            tag: 'dep-1',
            digest: DIGEST_A,
          },
          {
            deploymentId: 'dep-2',
            resourceType: 'service',
            projectId: 'my-proj',
            region: 'us-central1',
            repository: 'soldeck',
            packageName: 'api',
            tag: 'dep-2',
            digest: DIGEST_A,
          },
        ],
      }),
    );

    expect(result).toEqual({ removedCount: 4, leftoverItems: [] });
    expect(deletedVersions).toEqual([DIGEST_A]);
    expect(deletedPackages).toEqual(['api']);
  });

  it('keeps versions referenced by another environment or by another Artifact Registry tag and skips package deletion entirely', async () => {
    const deletedVersions: string[] = [];
    const promotedRef = formatArtifactRegistryDigestRef({
      region: 'us-central1',
      projectId: 'my-proj',
      repository: 'soldeck',
      packageName: 'api',
      digest: DIGEST_A,
    });
    const otherTagRef = formatArtifactRegistryDigestRef({
      region: 'us-central1',
      projectId: 'my-proj',
      repository: 'soldeck',
      packageName: 'api',
      digest: DIGEST_B,
    });

    const { adapter, calls } = makeAdapter((method, url) => {
      if (method === 'GET' && url.endsWith('/packages/api/tags/dep-promoted')) {
        return Response.json({
          name: 'projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/tags/dep-promoted',
          version: `projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/versions/${DIGEST_A}`,
        });
      }
      if (method === 'DELETE' && url.endsWith('/packages/api/tags/dep-promoted')) {
        return Response.json({});
      }
      if (method === 'GET' && url.endsWith('/packages/api/tags/dep-other-tag')) {
        return Response.json({
          name: 'projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/tags/dep-other-tag',
          version: `projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/versions/${DIGEST_B}`,
        });
      }
      if (method === 'DELETE' && url.endsWith('/packages/api/tags/dep-other-tag')) {
        return Response.json({});
      }
      if (method === 'GET' && url.includes('/packages/api/tags?filter=')) {
        return Response.json({
          tags: [{
            name: 'projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/tags/sibling-env-dep',
            version: `projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/versions/${DIGEST_B}`,
          }],
        });
      }
      if (method === 'DELETE' && url.includes('/versions/')) {
        deletedVersions.push(url);
        return Response.json({ done: true });
      }
      throw new Error(`Unexpected GCP call: ${method} ${url}`);
    });

    const result = await adapter.cleanupEnvironmentArtifacts(
      baseContext({
        images: [
          {
            deploymentId: 'dep-promoted',
            resourceType: 'service',
            projectId: 'my-proj',
            region: 'us-central1',
            repository: 'soldeck',
            packageName: 'api',
            tag: 'dep-promoted',
            digest: DIGEST_A,
          },
          {
            deploymentId: 'dep-other-tag',
            resourceType: 'service',
            projectId: 'my-proj',
            region: 'us-central1',
            repository: 'soldeck',
            packageName: 'api',
            tag: 'dep-other-tag',
            digest: DIGEST_B,
          },
        ],
        referencedImageDigests: [promotedRef],
      }),
    );

    expect(deletedVersions).toEqual([]);
    expect(result.removedCount).toBe(2); // both deployment tags removed
    expect(calls.some(c => c.url.includes('/versions?pageSize=1') || (c.method === 'DELETE' && c.url.endsWith('/packages/api')))).toBe(false);
    expect(result.leftoverItems).toHaveLength(2);
    expect(result.leftoverItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resourceType: 'service',
          artifactKind: 'image',
          nativeName: promotedRef,
          billable: false,
          driftOrOrphan: false,
          notes: expect.stringMatching(/Kept:.*another Environment/i),
        }),
        expect.objectContaining({
          resourceType: 'service',
          artifactKind: 'image',
          nativeName: otherTagRef,
          billable: false,
          driftOrOrphan: false,
          notes: expect.stringMatching(/Kept:.*sibling-env-dep/),
        }),
      ]),
    );
  });

  it('does not delete a package when another version or tag remains, recording a non-billable Kept item', async () => {
    const pkgWithVersion = {
      deploymentId: 'dep-v',
      resourceType: 'service' as const,
      projectId: 'my-proj',
      region: 'us-central1',
      repository: 'soldeck',
      packageName: 'team/api',
      tag: 'dep-v',
      digest: DIGEST_A,
    };
    const pkgWithTag = {
      deploymentId: 'dep-t',
      resourceType: 'job' as const,
      projectId: 'my-proj',
      region: 'us-central1',
      repository: 'soldeck',
      packageName: 'migrate',
      tag: 'dep-t',
      digest: DIGEST_B,
    };

    const { adapter, calls } = makeAdapter((method, url) => {
      if (method === 'GET' && url.endsWith('/packages/team%2Fapi/tags/dep-v')) {
        return Response.json({
          name: 'projects/my-proj/locations/us-central1/repositories/soldeck/packages/team%2Fapi/tags/dep-v',
          version: `projects/my-proj/locations/us-central1/repositories/soldeck/packages/team%2Fapi/versions/${DIGEST_A}`,
        });
      }
      if (method === 'DELETE' && url.endsWith('/packages/team%2Fapi/tags/dep-v')) {
        return Response.json({});
      }
      if (method === 'GET' && url.includes('/packages/team%2Fapi/tags?filter=')) {
        return Response.json({ tags: [] });
      }
      if (method === 'DELETE' && url.endsWith(`/packages/team%2Fapi/versions/${encodeURIComponent(DIGEST_A)}`)) {
        return Response.json({ done: true });
      }
      if (method === 'GET' && url.endsWith('/packages/team%2Fapi/versions?pageSize=1')) {
        return Response.json({
          versions: [{ name: `projects/my-proj/locations/us-central1/repositories/soldeck/packages/team%2Fapi/versions/${DIGEST_C}` }],
        });
      }

      if (method === 'GET' && url.endsWith('/packages/migrate/tags/dep-t')) {
        return Response.json({
          name: 'projects/my-proj/locations/us-central1/repositories/soldeck/packages/migrate/tags/dep-t',
          version: `projects/my-proj/locations/us-central1/repositories/soldeck/packages/migrate/versions/${DIGEST_B}`,
        });
      }
      if (method === 'DELETE' && url.endsWith('/packages/migrate/tags/dep-t')) {
        return Response.json({});
      }
      if (method === 'GET' && url.includes('/packages/migrate/tags?filter=')) {
        return Response.json({ tags: [] });
      }
      if (method === 'DELETE' && url.endsWith(`/packages/migrate/versions/${encodeURIComponent(DIGEST_B)}`)) {
        return Response.json({ done: true });
      }
      if (method === 'GET' && url.endsWith('/packages/migrate/versions?pageSize=1')) {
        return Response.json({ versions: [] });
      }
      if (method === 'GET' && url.endsWith('/packages/migrate/tags?pageSize=1')) {
        return Response.json({
          tags: [{ name: 'projects/my-proj/locations/us-central1/repositories/soldeck/packages/migrate/tags/manual' }],
        });
      }
      throw new Error(`Unexpected GCP call: ${method} ${url}`);
    });

    const result = await adapter.cleanupEnvironmentArtifacts(
      baseContext({ images: [pkgWithVersion, pkgWithTag] }),
    );

    expect(result.removedCount).toBe(4); // 2 tags + 2 versions
    expect(calls.some(c => c.method === 'DELETE' && (c.url.endsWith('/packages/team%2Fapi') || c.url.endsWith('/packages/migrate')))).toBe(false);
    expect(result.leftoverItems).toEqual([
      expect.objectContaining({
        resourceType: 'service',
        artifactKind: 'image_package',
        nativeName: formatArtifactRegistryPackageRef(pkgWithVersion),
        billable: false,
        driftOrOrphan: false,
        notes: 'Kept: Artifact Registry package still has other versions.',
      }),
      expect.objectContaining({
        resourceType: 'job',
        artifactKind: 'image_package',
        nativeName: formatArtifactRegistryPackageRef(pkgWithTag),
        billable: false,
        driftOrOrphan: false,
        notes: 'Kept: Artifact Registry package still has other tags.',
      }),
    ]);
  });

  it('skips package cleanup when another environment references a digest in that package even if tag had no digest', async () => {
    const referencedOtherDigest = formatArtifactRegistryDigestRef({
      region: 'us-central1',
      projectId: 'my-proj',
      repository: 'soldeck',
      packageName: 'api',
      digest: DIGEST_C,
    });

    const { adapter, calls } = makeAdapter((method, url) => {
      if (method === 'GET' && url.endsWith('/packages/api/tags/dep-1')) {
        return Response.json({ error: { code: 404, message: 'Tag not found.' } }, { status: 404 });
      }
      throw new Error(`Unexpected GCP call: ${method} ${url}`);
    });

    const result = await adapter.cleanupEnvironmentArtifacts(
      baseContext({
        images: [{
          deploymentId: 'dep-1',
          resourceType: 'service',
          projectId: 'my-proj',
          region: 'us-central1',
          repository: 'soldeck',
          packageName: 'api',
          tag: 'dep-1',
        }],
        referencedImageDigests: [referencedOtherDigest],
      }),
    );

    expect(result).toEqual({ removedCount: 1, leftoverItems: [] });
    expect(calls.map(c => `${c.method} ${c.url}`)).toEqual([
      'GET https://artifactregistry.googleapis.com/v1/projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/tags/dep-1',
    ]);
  });

  it('reports 403 and failed LRO on package inspection/deletion as billable leftovers', async () => {
    const listDenied = {
      deploymentId: 'dep-list-403',
      resourceType: 'service' as const,
      projectId: 'my-proj',
      region: 'us-central1',
      repository: 'soldeck',
      packageName: 'svc-a',
      tag: 'dep-list-403',
      digest: DIGEST_A,
    };
    const deleteDenied = {
      deploymentId: 'dep-del-403',
      resourceType: 'job' as const,
      projectId: 'my-proj',
      region: 'us-central1',
      repository: 'soldeck',
      packageName: 'job-b',
      tag: 'dep-del-403',
      digest: DIGEST_B,
    };
    const deleteOpFailed = {
      deploymentId: 'dep-op-fail',
      resourceType: 'service' as const,
      projectId: 'my-proj',
      region: 'us-central1',
      repository: 'soldeck',
      packageName: 'svc-c',
      tag: 'dep-op-fail',
      digest: DIGEST_C,
    };

    const { adapter } = makeAdapter((method, url) => {
      for (const [pkg, tag, digest] of [
        ['svc-a', 'dep-list-403', DIGEST_A],
        ['job-b', 'dep-del-403', DIGEST_B],
        ['svc-c', 'dep-op-fail', DIGEST_C],
      ] as const) {
        if (method === 'GET' && url.endsWith(`/packages/${pkg}/tags/${tag}`)) {
          return Response.json({ error: { code: 404, message: 'gone' } }, { status: 404 });
        }
        if (method === 'GET' && url.includes(`/packages/${pkg}/tags?filter=`)) {
          return Response.json({ tags: [] });
        }
        if (method === 'DELETE' && url.endsWith(`/packages/${pkg}/versions/${encodeURIComponent(digest)}`)) {
          return Response.json({ done: true });
        }
      }
      if (method === 'GET' && url.endsWith('/packages/svc-a/versions?pageSize=1')) {
        return Response.json({ error: { code: 403, message: 'Forbidden listing versions.' } }, { status: 403 });
      }
      if (method === 'GET' && url.endsWith('/packages/job-b/versions?pageSize=1')) {
        return Response.json({ versions: [] });
      }
      if (method === 'GET' && url.endsWith('/packages/job-b/tags?pageSize=1')) {
        return Response.json({ tags: [] });
      }
      if (method === 'DELETE' && url.endsWith('/packages/job-b')) {
        return Response.json({ error: { code: 403, message: 'Forbidden deleting package.' } }, { status: 403 });
      }
      if (method === 'GET' && url.endsWith('/packages/svc-c/versions?pageSize=1')) {
        return Response.json({ versions: [] });
      }
      if (method === 'GET' && url.endsWith('/packages/svc-c/tags?pageSize=1')) {
        return Response.json({ tags: [] });
      }
      if (method === 'DELETE' && url.endsWith('/packages/svc-c')) {
        return Response.json({
          name: 'projects/my-proj/locations/us-central1/operations/pkg-fail-op',
          done: true,
          error: { code: 7, message: 'Caller cannot delete package.' },
        });
      }
      throw new Error(`Unexpected GCP call: ${method} ${url}`);
    });

    const result = await adapter.cleanupEnvironmentArtifacts(
      baseContext({ images: [listDenied, deleteDenied, deleteOpFailed] }),
    );

    expect(result.removedCount).toBe(6); // 3 tags (404) + 3 versions
    expect(result.leftoverItems).toEqual([
      expect.objectContaining({
        resourceType: 'service',
        artifactKind: 'image_package',
        nativeName: formatArtifactRegistryPackageRef(listDenied),
        billable: true,
        driftOrOrphan: true,
        notes: expect.stringMatching(/Forbidden listing versions.*artifactregistry\.versions\.list/),
      }),
      expect.objectContaining({
        resourceType: 'job',
        artifactKind: 'image_package',
        nativeName: formatArtifactRegistryPackageRef(deleteDenied),
        billable: true,
        driftOrOrphan: true,
        notes: expect.stringMatching(/Forbidden deleting package.*artifactregistry\.packages\.delete/),
      }),
      expect.objectContaining({
        resourceType: 'service',
        artifactKind: 'image_package',
        nativeName: formatArtifactRegistryPackageRef(deleteOpFailed),
        billable: true,
        driftOrOrphan: true,
        notes: expect.stringMatching(/Caller cannot delete package.*artifactregistry\.packages\.delete/),
      }),
    ]);
  });

  it('treats 404 artifacts (including already-deleted packages) as removed and still cleans persisted digest when tag was already deleted before crash', async () => {
    const deletedVersions: string[] = [];
    const { adapter } = makeAdapter((method, url) => {
      if (method === 'GET' && url.endsWith('/packages/api/tags/dep-already-gone')) {
        return Response.json({ error: { code: 404, message: 'Tag not found.' } }, { status: 404 });
      }
      if (method === 'GET' && url.includes('/packages/api/tags?filter=')) {
        return Response.json({ tags: [] });
      }
      if (method === 'DELETE' && url.endsWith(`/packages/api/versions/${encodeURIComponent(DIGEST_A)}`)) {
        deletedVersions.push(DIGEST_A);
        return Response.json({ done: true });
      }
      if (method === 'GET' && url.endsWith('/packages/api/versions?pageSize=1')) {
        return Response.json({ versions: [] });
      }
      if (method === 'GET' && url.endsWith('/packages/api/tags?pageSize=1')) {
        return Response.json({ tags: [] });
      }
      if (method === 'DELETE' && url.endsWith('/packages/api')) {
        return Response.json({ error: { code: 404, message: 'Package already gone.' } }, { status: 404 });
      }
      if (method === 'GET' && url.endsWith('/packages/worker/tags/dep-all-missing')) {
        return Response.json({ error: { code: 404, message: 'Tag not found.' } }, { status: 404 });
      }
      if (method === 'GET' && url.includes('/packages/worker/tags?')) {
        return Response.json({ error: { code: 404, message: 'Package not found.' } }, { status: 404 });
      }
      if (method === 'GET' && url.endsWith('/packages/worker/versions?pageSize=1')) {
        return Response.json({ error: { code: 404, message: 'Package not found.' } }, { status: 404 });
      }
      if (method === 'DELETE' && url.includes('storage.googleapis.com')) {
        return Response.json({ error: { code: 404, message: 'No such object.' } }, { status: 404 });
      }
      throw new Error(`Unexpected GCP call: ${method} ${url}`);
    });

    const result = await adapter.cleanupEnvironmentArtifacts(
      baseContext({
        images: [
          {
            deploymentId: 'dep-already-gone',
            resourceType: 'service',
            projectId: 'my-proj',
            region: 'us-central1',
            repository: 'soldeck',
            packageName: 'api',
            tag: 'dep-already-gone',
            digest: DIGEST_A,
          },
          {
            deploymentId: 'dep-all-missing',
            resourceType: 'job',
            projectId: 'my-proj',
            region: 'us-central1',
            repository: 'soldeck',
            packageName: 'worker',
            tag: 'dep-all-missing',
            digest: DIGEST_C,
          },
        ],
        sourceArchives: [{
          deploymentId: 'dep-already-gone',
          bucket: 'shared-source-bucket',
          object: 'soldeck-github-app/my-proj/org-1/dep-already-gone/archive.tar.gz',
          generation: '42',
        }],
      }),
    );

    expect(deletedVersions).toEqual([DIGEST_A]);
    // api: tag 404 + version deleted + package 404 = 3; worker: tag 404 + version 404 + package 404 = 3; archive 404 = 1
    expect(result).toEqual({ removedCount: 7, leftoverItems: [] });
  });

  it('lists failed artifact deletions as billable leftovers with reasons, skips failed packages, and continues cleaning remaining artifacts', async () => {
    const tagDenied = {
      deploymentId: 'dep-tag-denied',
      resourceType: 'service' as const,
      projectId: 'my-proj',
      region: 'us-central1',
      repository: 'soldeck',
      packageName: 'api',
      tag: 'dep-tag-denied',
      digest: DIGEST_A,
    };
    const versionFailed = {
      deploymentId: 'dep-ver-fail',
      resourceType: 'job' as const,
      projectId: 'my-proj',
      region: 'us-central1',
      repository: 'soldeck',
      packageName: 'migrate',
      tag: 'dep-ver-fail',
      digest: DIGEST_B,
    };

    const { adapter, calls } = makeAdapter((method, url) => {
      if (method === 'GET' && url.endsWith('/packages/api/tags/dep-tag-denied')) {
        return Response.json({
          name: 'projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/tags/dep-tag-denied',
          version: `projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/versions/${DIGEST_A}`,
        });
      }
      if (method === 'DELETE' && url.endsWith('/packages/api/tags/dep-tag-denied')) {
        return Response.json({ error: { code: 403, message: 'Permission denied deleting tag.' } }, { status: 403 });
      }
      if (method === 'GET' && url.endsWith('/packages/migrate/tags/dep-ver-fail')) {
        return Response.json({
          name: 'projects/my-proj/locations/us-central1/repositories/soldeck/packages/migrate/tags/dep-ver-fail',
          version: `projects/my-proj/locations/us-central1/repositories/soldeck/packages/migrate/versions/${DIGEST_B}`,
        });
      }
      if (method === 'DELETE' && url.endsWith('/packages/migrate/tags/dep-ver-fail')) {
        return Response.json({});
      }
      if (method === 'GET' && url.includes('/packages/migrate/tags?filter=')) {
        return Response.json({ tags: [] });
      }
      if (method === 'DELETE' && url.endsWith(`/packages/migrate/versions/${encodeURIComponent(DIGEST_B)}`)) {
        return Response.json({ error: { code: 500, message: 'Backend error.' } }, { status: 500 });
      }
      if (method === 'DELETE' && url.includes('storage.googleapis.com')) {
        return Response.json({ error: { code: 403, message: 'Caller lacks storage.objects.delete.' } }, { status: 403 });
      }
      throw new Error(`Unexpected GCP call: ${method} ${url}`);
    });

    const result = await adapter.cleanupEnvironmentArtifacts(
      baseContext({
        images: [tagDenied, versionFailed],
        sourceArchives: [{
          deploymentId: 'dep-ver-fail',
          bucket: 'shared-source-bucket',
          object: 'soldeck-github-app/my-proj/org-1/dep-ver-fail/src.tar.gz',
          generation: '77',
        }],
      }),
    );

    expect(result.removedCount).toBe(1); // migrate tag was deleted
    expect(calls.some(c => c.url.includes('/versions?pageSize=1'))).toBe(false);
    expect(result.leftoverItems).toHaveLength(3);
    expect(result.leftoverItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resourceType: 'service',
          artifactKind: 'image',
          nativeName: formatArtifactRegistryTagRef(tagDenied),
          billable: true,
          driftOrOrphan: true,
          notes: expect.stringMatching(/Permission denied deleting tag.*artifactregistry\.tags\.delete/),
        }),
        expect.objectContaining({
          resourceType: 'job',
          artifactKind: 'image',
          nativeName: formatArtifactRegistryDigestRef({ ...versionFailed, digest: DIGEST_B }),
          billable: true,
          driftOrOrphan: true,
          notes: expect.stringMatching(/Backend error/),
        }),
        expect.objectContaining({
          resourceType: 'bucket',
          artifactKind: 'source_archive',
          nativeName: 'gs://shared-source-bucket/soldeck-github-app/my-proj/org-1/dep-ver-fail/src.tar.gz#77',
          billable: true,
          driftOrOrphan: true,
          notes: expect.stringMatching(/storage\.objects\.delete/),
        }),
      ]),
    );
  });

  it('deletes every generation of the exact tfstate/lock/iam-ledger objects and of the per-environment plan objects using runtime credentials', async () => {
    const base = 'https://storage.googleapis.com/storage/v1/b/soldeck-tfstate/o';
    const planPrefix = 'soldeck-artifacts/plans/org-1/env-a/my-proj/';
    const planManifest = `${planPrefix}plan-1/manifest.json`;
    const planApply = `${planPrefix}plan-1/apply.json`;
    const stateKey = 'soldeck/org-1/env-a/default.tfstate';
    const lockKey = 'soldeck/org-1/env-a/default.tflock';
    const ledgerKey = 'soldeck-artifacts/iam-ledger/org-1/env-a/my-proj.json';
    const markerKey = 'soldeck/org-1/env-a/install.json';
    const recordsKey = 'soldeck/org-1/env-a/records.json';
    const listUrl = (prefix: string) => `${base}?${new URLSearchParams({
      prefix, versions: 'true', fields: 'items(name,generation),nextPageToken',
    }).toString()}`;
    const del = (name: string, generation: string) => `${base}/${encodeURIComponent(name)}?generation=${generation}`;
    const listings: Record<string, Array<{ name: string; generation: string }>> = {
      // A sibling object sharing the name as a prefix must never be deleted.
      [listUrl(stateKey)]: [
        { name: stateKey, generation: '11' }, { name: stateKey, generation: '12' },
        { name: `${stateKey}.backup`, generation: '13' },
      ],
      [listUrl(lockKey)]: [],
      [listUrl(ledgerKey)]: [{ name: ledgerKey, generation: '21' }],
      [listUrl(markerKey)]: [{ name: markerKey, generation: '31' }],
      // The records copy, with an older version kept by the bucket's object versioning.
      [listUrl(recordsKey)]: [{ name: recordsKey, generation: '41' }, { name: recordsKey, generation: '42' }],
      [listUrl(planPrefix)]: [{ name: planManifest, generation: '101' }, { name: planApply, generation: '102' }],
    };

    const { adapter, calls } = makeAdapter(
      (method, url, authHeader) => {
        expect(authHeader).toBe('Bearer runtime-token');
        if (method === 'GET' && url === `${base}/${encodeURIComponent(ledgerKey)}?alt=media`) {
          return Response.json({ version: 2, bindings: [] });
        }
        if (method === 'GET' && listings[url]) return Response.json({ items: listings[url] });
        if (method === 'DELETE' && url === del(planApply, '102')) {
          return Response.json({ error: { code: 404, message: 'Already deleted.' } }, { status: 404 });
        }
        if (method === 'DELETE' && [del(stateKey, '11'), del(stateKey, '12'), del(ledgerKey, '21'), del(markerKey, '31'), del(recordsKey, '41'), del(recordsKey, '42'), del(planManifest, '101')].includes(url)) {
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected GCP call: ${method} ${url}`);
      },
      { stateBucket: 'soldeck-tfstate' },
    );

    const stateObjects = buildTeardownStateObjectsTarget({
      organizationId: 'org-1',
      environmentId: 'env-a',
      projectId: 'my-proj',
    });

    const result = await adapter.cleanupEnvironmentArtifacts(
      baseContext({ stateObjects }),
    );

    expect(result).toEqual({ removedCount: 8, leftoverItems: [] });
    expect(calls.map(c => `${c.method} ${c.url}`)).toEqual([
      `GET ${listUrl(stateKey)}`,
      `DELETE ${del(stateKey, '11')}`,
      `DELETE ${del(stateKey, '12')}`,
      `GET ${listUrl(lockKey)}`,
      `GET ${base}/${encodeURIComponent(ledgerKey)}?alt=media`,
      `GET ${listUrl(ledgerKey)}`,
      `DELETE ${del(ledgerKey, '21')}`,
      // The install marker is removed with the state it describes.
      `GET ${listUrl(markerKey)}`,
      `DELETE ${del(markerKey, '31')}`,
      // So is the records copy, every version of it.
      `GET ${listUrl(recordsKey)}`,
      `DELETE ${del(recordsKey, '41')}`,
      `DELETE ${del(recordsKey, '42')}`,
      `GET ${listUrl(planPrefix)}`,
      `DELETE ${del(planManifest, '101')}`,
      `DELETE ${del(planApply, '102')}`,
    ]);
  });

  it('keeps a runtime IAM ledger that still tracks bindings or cannot be read, and never deletes it', async () => {
    const ledgerKey = 'soldeck-artifacts/iam-ledger/org-1/env-a/my-proj.json';
    for (const ledgerResponse of [
      () => Response.json({ version: 2, bindings: [{ role: 'roles/cloudsql.instanceUser', member: 'serviceAccount:x@y.iam.gserviceaccount.com' }] }),
      () => Response.json({ error: { code: 403, message: 'Access denied reading ledger.' } }, { status: 403 }),
    ]) {
      const { adapter, calls } = makeAdapter(
        (method, url) => {
          if (method === 'GET' && url.includes('alt=media')) return ledgerResponse();
          if (method === 'GET') return Response.json({ items: [] });
          throw new Error(`Unexpected GCP call: ${method} ${url}`);
        },
        { stateBucket: 'soldeck-tfstate' },
      );
      const result = await adapter.cleanupEnvironmentArtifacts(baseContext({
        stateObjects: buildTeardownStateObjectsTarget({ organizationId: 'org-1', environmentId: 'env-a', projectId: 'my-proj' }),
      }));
      expect(result.leftoverItems).toEqual([
        expect.objectContaining({
          artifactKind: 'state_object',
          nativeName: `gs://soldeck-tfstate/${ledgerKey}`,
          billable: false,
          notes: expect.stringMatching(/^Kept: /),
        }),
      ]);
      expect(calls.some(c => c.method === 'DELETE')).toBe(false);
      expect(calls.some(c => c.method === 'GET' && c.url.includes('versions=true') && c.url.includes(encodeURIComponent(ledgerKey)))).toBe(false);
    }
  });

  it('reports tfstate bucket list/delete failures as state_object leftovers and refuses out-of-scope paths', async () => {
    const planPrefix = 'soldeck-artifacts/plans/org-1/env-a/my-proj/';
    const stateKey = 'soldeck/org-1/env-a/default.tfstate';
    const { adapter, calls } = makeAdapter(
      (method, url) => {
        if (method === 'DELETE') {
          return Response.json({ error: { code: 403, message: 'Access denied deleting state.' } }, { status: 403 });
        }
        if (method === 'GET' && url.includes('alt=media')) {
          return Response.json({ error: { code: 404, message: 'No such object.' } }, { status: 404 });
        }
        if (method === 'GET' && url.includes(`prefix=${encodeURIComponent(planPrefix)}`)) {
          return Response.json({ error: { code: 403, message: 'Access denied listing plans.' } }, { status: 403 });
        }
        if (method === 'GET' && url.includes(`prefix=${encodeURIComponent(stateKey)}`)) {
          return Response.json({ items: [{ name: stateKey, generation: '7' }] });
        }
        if (method === 'GET') return Response.json({});
        throw new Error(`Unexpected GCP call: ${method} ${url}`);
      },
      { stateBucket: 'soldeck-tfstate' },
    );

    const stateObjects = buildTeardownStateObjectsTarget({
      organizationId: 'org-1',
      environmentId: 'env-a',
      projectId: 'my-proj',
    });

    const result = await adapter.cleanupEnvironmentArtifacts(
      baseContext({ stateObjects }),
    );

    expect(result.removedCount).toBe(0);
    expect(result.leftoverItems).toEqual([
      expect.objectContaining({
        resourceType: 'bucket',
        artifactKind: 'state_object',
        nativeName: `gs://soldeck-tfstate/${stateKey}#7`,
        billable: true,
        driftOrOrphan: true,
        notes: expect.stringMatching(/Access denied deleting state.*storage\.objects\.delete/),
      }),
      expect.objectContaining({
        resourceType: 'bucket',
        artifactKind: 'state_object',
        nativeName: `gs://soldeck-tfstate/${planPrefix}`,
        billable: true,
        driftOrOrphan: true,
        notes: expect.stringMatching(/Access denied listing plans.*storage\.objects\.list/),
      }),
    ]);

    // Refuses any prefix or object belonging to another environment or missing a trailing slash,
    // before making a single request.
    const before = calls.length;
    await expect(
      adapter.cleanupEnvironmentArtifacts(
        baseContext({
          stateObjects: {
            exactObjects: ['soldeck/org-1/env-a/default.tfstate', 'soldeck/org-1/env-b/default.tfstate'],
            prefixes: [],
          },
        }),
      ),
    ).rejects.toThrow(/outside Environment scope/);

    await expect(
      adapter.cleanupEnvironmentArtifacts(
        baseContext({
          stateObjects: {
            exactObjects: [],
            prefixes: ['soldeck-artifacts/plans/org-1/env-a/my-proj'],
          },
        }),
      ),
    ).rejects.toThrow(/outside Environment scope/);
    expect(calls.length).toBe(before);
  });

  it('propagates AbortSignal aborts instead of reporting them as leftover items', async () => {
    const controller = new AbortController();
    controller.abort(new Error('Teardown worker lease lost.'));
    const { adapter } = makeAdapter(() => Response.json({}));

    await expect(
      adapter.cleanupEnvironmentArtifacts(
        baseContext({
          images: [{
            deploymentId: 'dep-1',
            resourceType: 'service',
            projectId: 'my-proj',
            region: 'us-central1',
            repository: 'soldeck',
            packageName: 'api',
            tag: 'dep-1',
            digest: DIGEST_A,
          }],
          signal: controller.signal,
        }),
      ),
    ).rejects.toThrow('Teardown worker lease lost.');
  });
  it("removes Soldeck's own image cleanup mark before deleting a version, but keeps a version with any other tag", async () => {
    const mark = 'soldeck-unused-' + 'a'.repeat(64);
    const base = 'https://artifactregistry.googleapis.com/v1/projects/my-proj/locations/us-central1/repositories/soldeck/packages/api';
    let otherTag = false;
    let markPresent = true;
    const { adapter, calls } = makeAdapter((method, url) => {
      const tagName = (tag: string) => `projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/tags/${tag}`;
      const version = `projects/my-proj/locations/us-central1/repositories/soldeck/packages/api/versions/${DIGEST_A}`;
      if (method === 'GET' && url === `${base}/tags/dep-1`) return Response.json({ name: tagName('dep-1'), version });
      if (method === 'DELETE' && url === `${base}/tags/dep-1`) return Response.json({});
      if (method === 'GET' && url.startsWith(`${base}/tags?filter=`)) {
        return Response.json({ tags: [
          ...(markPresent ? [{ name: tagName(mark), version }] : []),
          ...(otherTag ? [{ name: tagName('release'), version }] : []),
        ] });
      }
      if (method === 'DELETE' && url === `${base}/tags/${mark}`) {
        markPresent = false;
        return Response.json({});
      }
      if (method === 'DELETE' && url === `${base}/versions/${encodeURIComponent(DIGEST_A)}`) {
        expect(markPresent).toBe(false);
        return Response.json({ name: 'projects/12345/locations/us-central1/operations/del', done: true });
      }
      if (method === 'GET' && url.endsWith('/versions?pageSize=1')) return Response.json({ versions: [] });
      if (method === 'GET' && url.endsWith('/tags?pageSize=1')) return Response.json({ tags: [] });
      if (method === 'DELETE' && url === base) return Response.json({ name: 'projects/12345/locations/us-central1/operations/pkg', done: true });
      throw new Error(`Unexpected GCP call: ${method} ${url}`);
    });
    const images = [{
      deploymentId: 'dep-1', resourceType: 'service' as const, projectId: 'my-proj', region: 'us-central1',
      repository: 'soldeck', packageName: 'api', tag: 'dep-1', digest: DIGEST_A,
    }];
    const result = await adapter.cleanupEnvironmentArtifacts(baseContext({ images }));
    expect(result).toEqual({ removedCount: 3, leftoverItems: [] });
    expect(calls.some(call => call.method === 'DELETE' && call.url === `${base}/tags/${mark}`)).toBe(true);

    otherTag = true;
    markPresent = true;
    const kept = await adapter.cleanupEnvironmentArtifacts(baseContext({ images }));
    expect(kept.leftoverItems).toEqual([expect.objectContaining({ notes: 'Kept: Artifact Registry image digest still has other tag(s): release.' })]);
  });
});
