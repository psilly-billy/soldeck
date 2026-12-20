/**
 * The answer of `GET /api/environments/{id}/workspace` for UI tests that stub `fetch`: every
 * section empty unless given, sent the way the server sends it (lib/workspace-wire.ts). Without
 * digests or an ETag the page simply asks for everything again on the next poll.
 */
import {
  SETTLED_CHANGE, SETTLED_DEPLOYMENT, SETTLED_OPERATION, splitInFlight,
} from '../apps/web/src/lib/workspace-wire';

type Listed = { id: string; status: string };

export interface SnapshotSections {
  managed?: unknown[];
  changes?: unknown[];
  ownershipChanges?: unknown[];
  deployments?: { deployments: unknown[]; sources?: unknown[]; protectionNames?: Record<string, string>; nextCursor?: string };
  teardowns?: unknown[];
  operations?: unknown[] | null;
  /** The "Records copy" line; left out when not given, like a server from before that section. */
  recordsCopy?: unknown;
}

/** The sections as they travel, with `digests` when given. */
export function workspaceWire(sections: SnapshotSections = {}, digests: Record<string, string> = {}) {
  const history = { sources: [], protectionNames: {}, ...sections.deployments, deployments: sections.deployments?.deployments ?? [] };
  const [changes, changesInFlight] = splitInFlight((sections.changes ?? []) as Listed[], SETTLED_CHANGE);
  const [deployments, deploymentsInFlight] = splitInFlight(history.deployments as Listed[], SETTLED_DEPLOYMENT);
  const [operations, operationsInFlight] = sections.operations === null ? [null, null]
    : splitInFlight((sections.operations ?? []) as Listed[], SETTLED_OPERATION);
  return {
    digests,
    managed: sections.managed ?? [], changes, changesInFlight, ownershipChanges: sections.ownershipChanges ?? [],
    deployments: { ...history, deployments }, deploymentsInFlight, teardowns: sections.teardowns ?? [], operations, operationsInFlight,
    ...(sections.recordsCopy === undefined ? {} : { recordsCopy: sections.recordsCopy }),
  };
}

export function workspaceSnapshotResponse(sections: SnapshotSections = {}): Response {
  return Response.json(workspaceWire(sections));
}
