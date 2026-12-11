/**
 * What the resource list carries about the architecture map: when it was read, and which resource
 * types the last sync could not fully read (the Overview warns about those).
 *
 * The map itself (every node, edge and per-region coverage entry) is most of the bytes: about
 * 90 KB for a project with 90 nodes, against well under 1 KB per found resource. It is loaded on
 * its own (`GET /api/cloud-targets/{id}/architecture`) and only by the views that draw it.
 */
import { isArchitectureCoverageGap, type ProjectArchitecture } from '../../../../packages/core/src/project-architecture';

export interface ArchitectureSummary {
  projectId: string;
  discoveredAt: string;
  nodeCount: number;
  /** The coverage `source` of each resource type with a gap that needs attention, in snapshot order. */
  coverageGaps: string[];
}

export function summarizeArchitecture(architecture: ProjectArchitecture | null): ArchitectureSummary | null {
  if (!architecture) return null;
  return {
    projectId: architecture.projectId,
    discoveredAt: architecture.discoveredAt,
    nodeCount: architecture.nodes.length,
    coverageGaps: architecture.coverage.filter(isArchitectureCoverageGap).map(entry => entry.source),
  };
}
