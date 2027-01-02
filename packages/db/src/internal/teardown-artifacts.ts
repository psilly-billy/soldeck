/** The images and source archives a teardown removes from Soldeck's artifact storage, and its records of them. */
import { soldeckArtifactRepository } from '../../../core/src/system-resources';
import type { Pool, PoolClient } from 'pg';
import {
  formatArtifactRegistryDigestRef, parseArtifactRegistryDigestRef, type EnvironmentDestroyResourceInput,
  type TeardownImageArtifact, type TeardownSourceArchiveArtifact,
} from '../../../core/src/audit-teardown';
import type { TargetEnvironment } from './audit-teardown-records';

type DestroyedResource = Pick<EnvironmentDestroyResourceInput, 'id' | 'resourceType' | 'name'>;
type PersistedImageArtifactEntry = TeardownImageArtifact & { kind: 'teardown_image_artifact' };
type PersistedSourceArchiveEntry = TeardownSourceArchiveArtifact & { kind: 'teardown_source_archive_artifact' };
export type PersistedAuditResourceEntry =
  | DestroyedResource
  | PersistedImageArtifactEntry
  | PersistedSourceArchiveEntry;

/** Shared with the image build and the system-resource rule (`SOLDECK_ARTIFACT_REPOSITORY`). */
const SOLDECK_ARTIFACT_REPOSITORY = soldeckArtifactRepository();
const GENERATION_PATTERN = /^[1-9]\d*$/;

function isPersistedImageArtifact(entry: PersistedAuditResourceEntry): entry is PersistedImageArtifactEntry {
  return 'kind' in entry && entry.kind === 'teardown_image_artifact';
}

function isPersistedSourceArchive(entry: PersistedAuditResourceEntry): entry is PersistedSourceArchiveEntry {
  return 'kind' in entry && entry.kind === 'teardown_source_archive_artifact';
}

export function splitPersistedAuditResources(entries: readonly PersistedAuditResourceEntry[] | null): {
  destroyedResources: DestroyedResource[];
  imageArtifacts: TeardownImageArtifact[];
  sourceArchiveArtifacts: TeardownSourceArchiveArtifact[];
} {
  const destroyedResources: DestroyedResource[] = [];
  const imageArtifacts: TeardownImageArtifact[] = [];
  const sourceArchiveArtifacts: TeardownSourceArchiveArtifact[] = [];

  for (const entry of entries ?? []) {
    if (isPersistedImageArtifact(entry)) {
      const { kind: _kind, ...artifact } = entry;
      imageArtifacts.push(artifact);
    } else if (isPersistedSourceArchive(entry)) {
      const { kind: _kind, ...artifact } = entry;
      sourceArchiveArtifacts.push(artifact);
    } else {
      destroyedResources.push(entry);
    }
  }

  return { destroyedResources, imageArtifacts, sourceArchiveArtifacts };
}

export function mergeImageArtifacts(
  existing: readonly TeardownImageArtifact[],
  collected: readonly TeardownImageArtifact[],
): TeardownImageArtifact[] {
  const map = new Map<string, TeardownImageArtifact>();
  for (const item of [...existing, ...collected]) {
    const key = `${item.projectId}/${item.region}/${item.repository}/${item.packageName}:${item.tag}`;
    const prior = map.get(key);
    map.set(key, prior ? { ...prior, ...item, digest: item.digest ?? prior.digest } : item);
  }
  return [...map.values()];
}

export function mergeSourceArchiveArtifacts(
  existing: readonly TeardownSourceArchiveArtifact[],
  collected: readonly TeardownSourceArchiveArtifact[],
): TeardownSourceArchiveArtifact[] {
  const map = new Map<string, TeardownSourceArchiveArtifact>();
  for (const item of [...existing, ...collected]) {
    const key = `${item.bucket}/${item.object}#${item.generation ?? ''}`;
    if (!map.has(key)) map.set(key, item);
  }
  return [...map.values()];
}

export async function collectEnvironmentDeploymentArtifacts(
  client: PoolClient,
  organizationId: string,
  environment: Pick<TargetEnvironment, 'id' | 'projectId' | 'region'>,
): Promise<{
  imageArtifacts: TeardownImageArtifact[];
  sourceArchiveArtifacts: TeardownSourceArchiveArtifact[];
}> {
  const { rows } = await client.query<{
    deploymentId: string;
    sourceType: string | null;
    image: string | null;
    stagedBuildSource: unknown;
    resourceType: 'service' | 'job';
    resourceName: string;
  }>(
    `SELECT
       d.id AS "deploymentId",
       d.source_config->>'sourceType' AS "sourceType",
       d.image,
       d.staged_build_source AS "stagedBuildSource",
       mr.resource_type AS "resourceType",
       mr.name AS "resourceName"
     FROM deployments d
     JOIN managed_resources mr
       ON (mr.organization_id, mr.environment_id, mr.id) = (d.organization_id, d.environment_id, d.managed_resource_id)
     WHERE d.organization_id = $1
       AND d.environment_id = $2
       AND mr.adoption IS NULL
       AND mr.resource_type IN ('service', 'job')
     ORDER BY d.created_at, d.id`,
    [organizationId, environment.id],
  );

  const imageArtifacts: TeardownImageArtifact[] = [];
  const sourceArchiveArtifacts: TeardownSourceArchiveArtifact[] = [];

  for (const row of rows) {
    if (row.sourceType === 'git_cloud_build') {
      const parsed = typeof row.image === 'string' ? parseArtifactRegistryDigestRef(row.image) : null;
      const matchesTarget =
        parsed !== null &&
        parsed.projectId === environment.projectId &&
        parsed.repository === SOLDECK_ARTIFACT_REPOSITORY &&
        parsed.packageName === row.resourceName;
      imageArtifacts.push({
        deploymentId: row.deploymentId,
        resourceType: row.resourceType,
        projectId: environment.projectId,
        region: matchesTarget ? parsed.region : environment.region,
        repository: SOLDECK_ARTIFACT_REPOSITORY,
        packageName: row.resourceName,
        tag: row.deploymentId,
        ...(matchesTarget ? { digest: parsed.digest } : {}),
      });
    }

    if (row.stagedBuildSource && typeof row.stagedBuildSource === 'object' && !Array.isArray(row.stagedBuildSource)) {
      const staged = row.stagedBuildSource as Record<string, unknown>;
      const bucket = typeof staged.bucket === 'string' && staged.bucket.trim() ? staged.bucket.trim() : null;
      const object = typeof staged.object === 'string' && staged.object.trim() ? staged.object.trim() : null;
      const generation = typeof staged.generation === 'string' && GENERATION_PATTERN.test(staged.generation)
        ? staged.generation
        : undefined;
      if (bucket && object) {
        sourceArchiveArtifacts.push({
          deploymentId: row.deploymentId,
          bucket,
          object,
          ...(generation ? { generation } : {}),
        });
      }
    }
  }

  return {
    imageArtifacts: mergeImageArtifacts([], imageArtifacts),
    sourceArchiveArtifacts: mergeSourceArchiveArtifacts([], sourceArchiveArtifacts),
  };
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/**
 * The images of Soldeck's repository that something outside the torn-down Environment names, which
 * the teardown therefore keeps: every deployment of another Environment, and every first image a
 * new service of another Environment still waits to deploy. Such a first image has no deployment
 * yet (the service is set up first, which may wait for approval), and it can be an image this
 * Environment built: a service copied to another environment runs the image of the one it was
 * copied from.
 */
export async function findOtherEnvironmentImageDigests(
  pool: Pool,
  organizationId: string,
  environmentId: string,
  projectIds: readonly string[],
): Promise<string[]> {
  const uniqueProjects = [...new Set(projectIds)];
  if (uniqueProjects.length === 0) return [];
  const projectSet = new Set(uniqueProjects);
  const patterns = uniqueProjects.map(
    projectId => `%-docker.pkg.dev/${escapeSqlLike(projectId)}/${SOLDECK_ARTIFACT_REPOSITORY}/%@sha256:%`,
  );

  const { rows } = await pool.query<{ image: string | null; sourceImage: string | null }>(
    `SELECT DISTINCT
       d.image,
       d.source_config->>'image' AS "sourceImage"
     FROM deployments d
     WHERE NOT (d.organization_id = $1 AND d.environment_id = $2)
       AND (
         (d.image IS NOT NULL AND d.image LIKE ANY($3::text[]))
         OR (d.source_config->>'image' IS NOT NULL AND d.source_config->>'image' LIKE ANY($3::text[]))
       )
     UNION
     SELECT sc.github_deploy->>'image', NULL
     FROM structural_changes sc
     WHERE NOT (sc.organization_id = $1 AND sc.environment_id = $2)
       AND sc.github_deploy->>'kind' = 'image'
       AND sc.status <> 'discarded'
       AND NOT (sc.github_deploy ? 'ended')
       AND sc.github_deploy->>'image' LIKE ANY($3::text[])`,
    [organizationId, environmentId, patterns],
  );

  const refs = new Set<string>();
  for (const row of rows) {
    for (const candidate of [row.image, row.sourceImage]) {
      if (!candidate) continue;
      const parsed = parseArtifactRegistryDigestRef(candidate);
      if (parsed && projectSet.has(parsed.projectId) && parsed.repository === SOLDECK_ARTIFACT_REPOSITORY) {
        refs.add(formatArtifactRegistryDigestRef(parsed));
      }
    }
  }
  return [...refs];
}
