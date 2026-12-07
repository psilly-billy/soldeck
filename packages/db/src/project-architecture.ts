import type { Pool, PoolClient } from 'pg';
import { CloudTargetNotFound, isCompleteArchitectureCoverage, type ProjectArchitecture } from '@soldeck/core';

export async function readProjectArchitecture(pool: Pool, organizationId: string, cloudTargetId: string): Promise<ProjectArchitecture | null> {
  const { rows: [row] } = await pool.query<{ snapshot: ProjectArchitecture | null }>(
    `SELECT pa.snapshot FROM cloud_targets ct
     LEFT JOIN project_architectures pa
       ON pa.organization_id = ct.organization_id AND pa.cloud_target_id = ct.id
     WHERE ct.organization_id = $1 AND ct.id = $2 AND ct.disconnected_at IS NULL`,
    [organizationId, cloudTargetId],
  );
  if (!row) throw new CloudTargetNotFound('Project not found.');
  return row.snapshot;
}

export function retainIncompleteArchitecture(current: ProjectArchitecture, previous: ProjectArchitecture): ProjectArchitecture {
  if (previous.projectId !== current.projectId) return current;
  const incompleteSources = new Set(current.coverage.filter(coverage => !isCompleteArchitectureCoverage(coverage)).map(coverage => coverage.source));
  const scanFailed = incompleteSources.has('architecture');
  if (incompleteSources.size === 0) return current;

  const nodes = new Map(current.nodes.map(node => [node.id, node]));
  const retained = new Set<string>();
  const previousNodes = new Map(previous.nodes.map(node => [node.id, node]));
  for (const old of previous.nodes) {
    if (!old.source || (!scanFailed && !incompleteSources.has(old.source)) || nodes.get(old.id)?.source) continue;
    retained.add(old.id);
    nodes.set(old.id, { ...old, stale: true });
  }

  const edges = [...current.edges];
  for (const edge of previous.edges) {
    const owner = previousNodes.get(edge.from)?.source ? edge.from : edge.to;
    if (!retained.has(owner)) continue;
    for (const id of [edge.from, edge.to]) {
      if (nodes.has(id)) continue;
      const old = previousNodes.get(id);
      if (old) {
        // A completed source can confirm that a node disappeared. Keep only its reference.
        nodes.set(id, old.source
          ? { id: old.id, kind: 'external-reference', name: old.name, region: old.region }
          : old);
      }
    }
    if (nodes.has(edge.from) && nodes.has(edge.to)) edges.push(edge);
  }
  return { ...current, nodes: [...nodes.values()], edges };
}

export async function saveProjectArchitecture(
  client: PoolClient,
  organizationId: string,
  cloudTargetId: string,
  snapshot: ProjectArchitecture,
) {
  // The discovery worker holds the connected target's row lock while saving.
  const { rows: [previous] } = await client.query<{ snapshot: ProjectArchitecture }>(
    'SELECT snapshot FROM project_architectures WHERE organization_id = $1 AND cloud_target_id = $2',
    [organizationId, cloudTargetId],
  );
  const merged = previous ? retainIncompleteArchitecture(snapshot, previous.snapshot) : snapshot;
  await client.query(
    `INSERT INTO project_architectures (organization_id, cloud_target_id, discovered_at, snapshot)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (organization_id, cloud_target_id) DO UPDATE
       SET discovered_at = EXCLUDED.discovered_at, snapshot = EXCLUDED.snapshot`,
    [organizationId, cloudTargetId, snapshot.discoveredAt, merged],
  );
}
