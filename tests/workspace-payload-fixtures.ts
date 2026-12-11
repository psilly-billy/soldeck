/**
 * A project with the amount of history a workspace sees after some weeks of use, for the tests that
 * measure what one open workspace page costs: Managed Resources of every kind, structural changes,
 * Deployments, Operations, found (External) resources and an architecture snapshot.
 *
 * The counts and row sizes copy the shape of a real install after a few weeks (about 70 changes,
 * 10 Deployments, 45 Operations, 27 Managed Resources, an architecture snapshot of about 90 nodes,
 * 130 edges and 35 coverage entries across regions). Every value is made up.
 */
import type { Pool } from 'pg';

export interface WorkspaceWorld {
  targetId: string;
  environmentId: string;
  projectId: string;
}

const REGIONS = ['europe-west1', 'europe-west4', 'us-central1', 'us-east1', 'asia-east1', 'asia-northeast1', 'africa-south1'];

/** An architecture snapshot shaped like what the architecture scan stores. */
export function syntheticArchitecture(projectId: string, nodeCount = 94, edgeCount = 134, coverageCount = 35) {
  const nodes = Array.from({ length: nodeCount }, (_, index) => ({
    id: `//run.googleapis.com/projects/${projectId}/locations/${REGIONS[index % REGIONS.length]}/services/node-${index}`,
    kind: index % 3 === 0 ? 'cloud-run' : index % 3 === 1 ? 'bucket' : 'service-account',
    name: `node-${index}`,
    region: REGIONS[index % REGIONS.length],
    source: 'architecture',
    details: { image: `europe-docker.pkg.dev/${projectId}/images/app:${'a'.repeat(40)}`, ingress: 'all', serviceAccount: `sa-${index}@${projectId}.iam.gserviceaccount.com` },
  }));
  const edges = Array.from({ length: edgeCount }, (_, index) => ({
    id: `edge-${index}`,
    from: nodes[index % nodeCount]!.id,
    to: nodes[(index * 7 + 1) % nodeCount]!.id,
    kind: 'uses',
    label: 'runs as',
  }));
  const coverage = Array.from({ length: coverageCount }, (_, index) => ({
    source: `source-${index}`,
    status: index % 9 === 0 ? 'denied' : 'complete',
    count: index,
    issues: REGIONS.map(region => ({
      scope: region, status: 'policy_restricted', reason: 'region_not_opened',
      message: `Google has not opened ${region} to this project, so nothing can exist there.`,
    })),
  }));
  return { projectId, discoveredAt: '2026-12-01T09:00:00.000Z', nodes, edges, coverage };
}

const KINDS = ['service', 'job', 'database', 'secret', 'bucket'] as const;

export async function seedWorkspaceWorld(pool: Pool, organizationId: string, options: {
  projectId: string;
  label: string;
  externalCount: number;
  register: (projectId: string, label: string) => Promise<{ targetId: string; environmentId: string }>;
}): Promise<WorkspaceWorld> {
  const { targetId, environmentId } = await options.register(options.projectId, options.label);
  const one = async (sql: string, values: unknown[]) => String((await pool.query<{ id: string }>(sql, values)).rows[0]!.id);
  const resourceIds: string[] = [];
  for (let index = 0; index < 27; index++) {
    const kind = KINDS[index % KINDS.length]!;
    const spec = {
      image: `europe-docker.pkg.dev/${options.projectId}/images/app-${index}:latest`,
      env: Array.from({ length: 6 }, (_, n) => ({ name: `VARIABLE_${n}`, value: `value-${n}` })),
      cpu: '1', memory: '512Mi', minInstances: 0, maxInstances: 3,
    };
    resourceIds.push(await one(
      `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
       VALUES ($1, $2, $3, $4, $5::jsonb, $5::jsonb, 'healthy') RETURNING id`,
      [organizationId, environmentId, kind, `${options.label}-${kind}-${index}`, JSON.stringify(spec)]));
  }
  for (let index = 0; index < 72; index++) {
    await pool.query(
      `INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status, diff_summary, plan_output, created_at, completed_at)
       VALUES ($1, $2, $3, 'plan_apply', 'succeeded', $4::jsonb, $5, now() - ($6 || ' minutes')::interval, now() - ($6 || ' minutes')::interval)`,
      [organizationId, environmentId, resourceIds[index % resourceIds.length], JSON.stringify({ add: 0, change: 1, destroy: 0, fields: ['env', 'image'] }),
        'Plan: 0 to add, 1 to change, 0 to destroy. '.repeat(8), String(index * 30)]);
  }
  for (let index = 0; index < 10; index++) {
    await pool.query(
      `INSERT INTO deployments (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status, build_logs, created_at)
       VALUES ($1, $2, $3, '{"repo":"example/app","branch":"main"}'::jsonb, $4, 'someone@example.com', 'succeeded', $5, now() - ($6 || ' hours')::interval)`,
      [organizationId, environmentId, resourceIds[0], 'abcdef1234567890'.repeat(2).slice(0, 40), 'Step 1/9 : FROM node:24\n'.repeat(60), String(index)]);
  }
  for (let index = 0; index < 45; index++) {
    await pool.query(
      `INSERT INTO operations (organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id, environment_id, status, preview_summary, logs, created_at)
       VALUES ($1, 'db_backup', 'managed', $2, $3, $4, $5, 'succeeded', $6, $7, now() - ($8 || ' hours')::interval)`,
      [organizationId, resourceIds[2], `${options.label}-database-2`, targetId, environmentId, 'Back up the database now.',
        Array.from({ length: 12 }, (_, n) => `step ${n}: waiting for Cloud SQL to finish the backup`), String(index)]);
  }
  for (let index = 0; index < options.externalCount; index++) {
    const kind = KINDS[index % KINDS.length]!;
    const metadata = kind === 'service'
      ? { uri: `https://ext-${index}-abc123-ew.a.run.app`, latestReadyRevision: `ext-${index}-00007-xyz`, updateTime: '2026-11-30T10:00:00Z',
          labels: { team: 'web' }, cloudSqlConnections: [], secretReferences: [] }
      : kind === 'bucket'
        ? { storageClass: 'STANDARD', timeCreated: '2026-10-01T10:00:00Z', labels: {}, versioningEnabled: false,
            uniformBucketLevelAccess: true, publicAccessPrevention: 'enforced' }
        : { createTime: '2026-10-01T10:00:00Z', labels: {} };
    await pool.query(
      `INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region, status, metadata)
       VALUES ($1, $2, $3, $4, 'europe-west1', 'ready', $5::jsonb)`,
      [organizationId, targetId, kind, `${options.label}-ext-${index}`, JSON.stringify(metadata)]);
  }
  await pool.query(
    `INSERT INTO project_architectures (organization_id, cloud_target_id, discovered_at, snapshot) VALUES ($1, $2, now(), $3::jsonb)`,
    [organizationId, targetId, JSON.stringify(syntheticArchitecture(options.projectId))]);
  return { targetId, environmentId, projectId: options.projectId };
}
