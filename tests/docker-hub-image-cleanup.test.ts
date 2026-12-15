/**
 * Image cleanup and teardown never touch a Docker Hub image: Soldeck cleans only its own Artifact
 * Registry repository. A deploy of `docker.io/...@sha256:...` asks nothing of Artifact Registry before
 * or after its rollout about that image, and a teardown leaves it alone.
 */
import { describe, expect, it, vi } from 'vitest';
import { parseArtifactRegistryDigestRef } from '../packages/core/src/audit-teardown';
import { parseRepositoryImageRef } from '../packages/core/src/image-cleanup';
import { GcpCloudAuditAdapter } from '../packages/gcp/src/gcp-cloud-audit-adapter';
import { clearUnusedImageMark, rolloutImageCleanup } from '../packages/gcp/src/image-cleanup';

const HUB = `docker.io/library/nginx@sha256:${'a'.repeat(64)}`;

describe('a Docker Hub image', () => {
  it('is no image of an Artifact Registry repository', () => {
    expect(parseRepositoryImageRef(HUB)).toBeNull();
    expect(parseArtifactRegistryDigestRef(HUB)).toBeNull();
  });

  it('is never marked, unmarked or read by the rollout hooks of image cleanup', async () => {
    const request = { requestJson: vi.fn(async () => { throw new Error('no Google request may be made for a Docker Hub image'); }) };
    await expect(clearUnusedImageMark(request, HUB)).resolves.toBeNull();
    await expect(rolloutImageCleanup(request, async () => 'busy').beforeRollout({ projectId: 'p', region: 'us-central1' }, HUB)).resolves.toEqual([]);
    expect(request.requestJson).not.toHaveBeenCalled();
  });

  it('is left alone by teardown artifact cleanup', async () => {
    const fetchImpl = vi.fn();
    const adapter = new GcpCloudAuditAdapter({ fetchImpl: fetchImpl as typeof fetch, accessToken: 'runtime-token' });
    const result = await adapter.cleanupEnvironmentArtifacts({
      organizationId: 'org-1', environmentId: 'env-a', environmentName: 'dev', cloudTargetId: 'ct-1', projectId: 'my-proj',
      region: 'us-central1', images: [], sourceArchives: [], referencedImageDigests: [HUB],
    });
    expect(result).toEqual({ removedCount: 0, leftoverItems: [] });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
