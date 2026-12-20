/**
 * `GET /api/environments/{id}/workspace`: everything the open workspace polls, in one request.
 *
 * The workspace used to ask ten addresses every 2 seconds while work ran (Services, Jobs,
 * Databases, Secrets, Buckets, structural changes, ownership changes, Deployments, teardowns and
 * Operations). Each answer paid the whole request pipeline again: the access key, the sign-in,
 * the project-reach check and the account-scope lookup. This answer pays them once.
 *
 * ## Same rules as the ten
 *
 * The address is `/api/environments/{id}/...`, so the account-scope guard (project-scope.ts)
 * answers an Environment that does not exist and one in a project the account cannot reach with
 * the same `404 Not found.` before this code runs, exactly as for each of the ten. Each section is
 * then read through the same store call as its own route, with the same actor, so every filter the
 * stores apply (hidden projects, reach) holds here too. tests/workspace-snapshot.test.ts compares
 * every section with the answer of its own route.
 *
 * Two sections may fail without failing the page, as before: ownership changes (read as an empty
 * list) and Operations (`null`: the page keeps what it showed).
 *
 * The `worker` section says whether the background worker reports in (the same check as
 * `GET /api/health`), so an open workspace learns that the worker stopped within one poll and the
 * app shell needs no health read of its own meanwhile (components/worker-status.tsx). Only the
 * status travels, so the section's digest changes only when the status does. A failed read is
 * `unknown`, which shows nothing. Operations are those of the
 * Environment's project, newest 40, read with that filter in the database instead of reading the
 * newest 100 of every project and filtering in the browser.
 *
 * The `recordsCopy` section is the Environment's "Records copy" line (when the worker last saved
 * its records into the records bucket, or why not), so the line follows the worker's writes while
 * the page stays open instead of showing what it read when the page loaded. `null` when it could
 * not be read.
 *
 * ## Only what changed
 *
 * The answer is split into sections (lib/workspace-wire.ts): the lists that change while work runs
 * (structural changes, Deployments, Operations) send their history with the items in flight as
 * markers, and the items in flight in a section of their own. Every section has a digest (a hash
 * of its JSON). The answer carries all digests and the ETag (a hash of the digests). A poll sends:
 * - `If-None-Match` with the last ETag: nothing changed answers `304` with no body;
 * - `X-Soldeck-Known` with the digests it holds (`changes=<digest>,operations=<digest>`): a section
 *   whose digest is the same is left out of the answer, and the page keeps its copy.
 * So an idle poll costs no body at all, and a poll while a change applies carries that one change.
 * The digests are hashes of what this account may read, so they say nothing it could not read.
 * Nothing is cached on the server: every poll reads the database, so the answer is never stale.
 */
import type { ActorContext } from '../../../packages/core/src/actor';
import { CloudTargetNotFound } from '@soldeck/core';
import { DeploymentNotFound, InvalidDeploymentConfig } from '../../../packages/core/src/deployments';
import { ManagedResourceNotFound } from '../../../packages/core/src/managed-resources';
import { TeardownNotFound } from '../../../packages/core/src/audit-teardown';
import { isUuid } from '../../../packages/core/src/applications';
import { respond } from './api-route';
import { jsonWithEtag, sectionDigest } from './conditional-json';
import { authorizeRequest, jsonNoStore } from './auth';
import { getAuditTeardown, type GetAuditTeardown } from './audit-teardown-api';
import { getDeployments } from './deployments-api';
import { getManagedExtras } from './managed-extras-api';
import { getManagedResources } from './managed-resources-api';
import { getOperationsService, type GetOperationsService } from './operations-api';
import { DEFAULT_ORGANIZATION_ID, readRecordsCopyStatus, workerHeartbeatDetails, type RecordsCopyStatus } from '@soldeck/db';
import { getOwnershipRuntime, getRuntime } from './runtime';
import {
  KNOWN_SECTIONS_HEADER, SETTLED_CHANGE, SETTLED_DEPLOYMENT, SETTLED_OPERATION, WIRE_SECTIONS, splitInFlight, type WireSection,
  type WireWorker,
} from './lib/workspace-wire';

/** Operations the workspace shows: the newest of the Environment's project. */
export const WORKSPACE_OPERATIONS_LIMIT = 40;

const DIGEST = /^[A-Za-z0-9_-]{8,64}$/;

export interface WorkspaceSnapshotDependencies {
  extras: (actor: ActorContext) => Promise<{ listAllForEnvironment(environmentId: string): Promise<unknown[]> }>;
  changes: (actor: ActorContext) => Promise<{ listChangesForEnvironment(environmentId: string): Promise<unknown[]> }>;
  ownership: (actor: ActorContext) => Promise<{ list(environmentId: string): Promise<unknown[]> }>;
  deployments: (actor: ActorContext) => Promise<{
    listDeployments(environmentId: string): Promise<{ id: string }[]>;
    listSources(environmentId: string): Promise<unknown[]>;
    listProtectionNames(environmentId: string): Promise<Record<string, string>>;
  }>;
  teardowns: GetAuditTeardown;
  operations: GetOperationsService;
  /** The background worker's status, as `GET /api/health` reads it. */
  worker: () => Promise<WireWorker['status']>;
  /** The Environment's records-copy status, as the "Records copy" line shows it. */
  recordsCopy: (actor: ActorContext, environmentId: string) => Promise<RecordsCopyStatus | null>;
}

/** The worker heartbeat check of `GET /api/health` (apps/web/src/health-api.ts), for the same organization. */
async function workerStatus(): Promise<WireWorker['status']> {
  return (await workerHeartbeatDetails((await getRuntime()).pool, DEFAULT_ORGANIZATION_ID)).status;
}

async function recordsCopyStatus(actor: ActorContext, environmentId: string): Promise<RecordsCopyStatus | null> {
  return readRecordsCopyStatus((await getRuntime()).pool, actor.organizationId, environmentId,
    { fake: process.env.SOLDECK_USE_FAKE_CLOUD === 'true' });
}

const defaults: WorkspaceSnapshotDependencies = {
  extras: getManagedExtras,
  changes: getManagedResources,
  ownership: getOwnershipRuntime,
  deployments: getDeployments,
  teardowns: getAuditTeardown,
  operations: getOperationsService,
  worker: workerStatus,
  recordsCopy: recordsCopyStatus,
};

/** The ETag for a set of digests: weak, because the same data may be sent as a different body. */
export function snapshotEtag(digests: Readonly<Record<string, string>>): string {
  return `W/"${sectionDigest(WIRE_SECTIONS.map(section => `${section}=${digests[section] ?? ''}`).join(','))}"`;
}

/** The digests a page says it holds. Anything malformed is ignored, so the section is simply sent. */
export function parseKnownSections(header: string | null): Partial<Record<WireSection, string>> {
  const known: Partial<Record<WireSection, string>> = {};
  if (!header || header.length > 1024) return known;
  for (const part of header.split(',')) {
    const [name, digest] = part.trim().split('=', 2);
    if ((WIRE_SECTIONS as readonly string[]).includes(name ?? '') && digest && DIGEST.test(digest)) {
      known[name as WireSection] = digest;
    }
  }
  return known;
}

function logSectionFailure(section: string, error: unknown) {
  // The page shows the section as before; the cause stays on the server console, without the request body.
  console.error(`Workspace snapshot: the ${section} section could not be read: ${error instanceof Error ? error.message : String(error)}`);
}

export async function readWorkspaceSnapshot(
  actor: ActorContext, environmentId: string, deps: WorkspaceSnapshotDependencies = defaults,
) {
  const [extras, changeStore, ownership, deploymentStore, teardownStore, operationStore] = await Promise.all([
    deps.extras(actor), deps.changes(actor), deps.ownership(actor), deps.deployments(actor), deps.teardowns(actor), deps.operations(actor),
  ]);
  // Managed Resources first: it answers "Environment not found." for an id that names nothing,
  // exactly as the five lists of one kind did, before anything else is read.
  const managed = await extras.listAllForEnvironment(environmentId);
  if (!isUuid(environmentId)) throw new DeploymentNotFound('Environment not found.');
  const [changes, ownershipChanges, history, sources, protectionNames, teardowns, operations, worker, recordsCopy] = await Promise.all([
    changeStore.listChangesForEnvironment(environmentId),
    ownership.list(environmentId).catch(error => { logSectionFailure('ownership changes', error); return []; }),
    deploymentStore.listDeployments(environmentId),
    deploymentStore.listSources(environmentId),
    deploymentStore.listProtectionNames(environmentId),
    teardownStore.listTeardowns(environmentId),
    operationStore.listOperations({ limit: WORKSPACE_OPERATIONS_LIMIT }, { projectOfEnvironment: environmentId })
      .catch(error => { logSectionFailure('operations', error); return null; }),
    deps.worker().catch(error => { logSectionFailure('worker', error); return 'unknown' as const; }),
    deps.recordsCopy(actor, environmentId).catch(error => { logSectionFailure('records copy', error); return null; }),
  ]);
  // The same shape `GET /api/environments/{id}/deployments` answers without a filter or a cursor.
  const deployments = {
    deployments: history, sources, protectionNames,
    nextCursor: history.length === 100 ? history.at(-1)?.id : undefined,
  };
  return {
    managed, changes, ownershipChanges, deployments, teardowns, operations, worker: { status: worker } satisfies WireWorker, recordsCopy,
  };
}

type Snapshot = Awaited<ReturnType<typeof readWorkspaceSnapshot>>;
type Listed = { id: string; status: string };

/** The snapshot as it travels (lib/workspace-wire.ts). */
export function toWireSections(snapshot: Snapshot): Record<WireSection, unknown> {
  const [changes, changesInFlight] = splitInFlight(snapshot.changes as Listed[], SETTLED_CHANGE);
  const [history, deploymentsInFlight] = splitInFlight(snapshot.deployments.deployments as unknown as Listed[], SETTLED_DEPLOYMENT);
  const [operations, operationsInFlight] = snapshot.operations
    ? splitInFlight(snapshot.operations as unknown as Listed[], SETTLED_OPERATION) : [null, null];
  return {
    managed: snapshot.managed, changes, changesInFlight, ownershipChanges: snapshot.ownershipChanges,
    deployments: { ...snapshot.deployments, deployments: history }, deploymentsInFlight,
    teardowns: snapshot.teardowns, operations, operationsInFlight, worker: snapshot.worker, recordsCopy: snapshot.recordsCopy,
  };
}

export function getWorkspaceSnapshot(
  environmentId: string, request: Request, deps: WorkspaceSnapshotDependencies = defaults,
): Promise<Response> {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    const snapshot = await readWorkspaceSnapshot(actor, environmentId, deps);
    // `undefined` fields are dropped by JSON, so digest what is sent.
    const sections = JSON.parse(JSON.stringify(toWireSections(snapshot))) as Record<WireSection, unknown>;
    const digests = Object.fromEntries(WIRE_SECTIONS.map(section => [section, sectionDigest(sections[section])])) as
      Record<WireSection, string>;
    const etag = snapshotEtag(digests);
    const known = parseKnownSections(request.headers.get(KNOWN_SECTIONS_HEADER));
    const body: Record<string, unknown> = { digests };
    for (const section of WIRE_SECTIONS) {
      if (known[section] !== digests[section]) body[section] = sections[section];
    }
    return jsonWithEtag(request, body, etag);
  }, {
    failure: 'Could not load this workspace. Try again.',
    errors: error => {
      if (error instanceof ManagedResourceNotFound || error instanceof DeploymentNotFound ||
          error instanceof TeardownNotFound || error instanceof CloudTargetNotFound) {
        return jsonNoStore({ error: error.message }, { status: 404 });
      }
      if (error instanceof InvalidDeploymentConfig) return jsonNoStore({ error: error.message }, { status: 400 });
      return null;
    },
  });
}
