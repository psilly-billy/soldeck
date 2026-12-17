/**
 * "Create project": a new Google Cloud project, created as the signed-in Google account.
 *
 * - `GET /api/account/project-creation/options` answers where the project can go (the account's
 *   organisations and folders, each with whether the account holds
 *   `resourcemanager.projects.create` there) and which billing accounts it can link
 *   (`billing.resourceAssociate`). Read-only. An option is not selectable only when Google would
 *   refuse it; a check that failed leaves the option selectable and Google decides.
 * - `POST /api/account/project-creation` (`{ displayName, projectId, parent, billingAccount,
 *   defaultRegion }`, JSON only) records the creation and queues it for the worker, in one
 *   transaction, and answers 202 at once. It changes nothing in Google Cloud; with an organisation
 *   or folder chosen it may read the account's organisations and folders (a read only, a failure is
 *   ignored) to show the parent's name. The worker creates the project,
 *   waits for Google, links the billing account when one was chosen and adds the project to
 *   Soldeck, saving each step (packages/db/src/project-creation.ts), so a closed browser, a
 *   restarted web server or a restarted worker never leaves a creation half-done and unexplained.
 *   A second POST for a project ID the account is creating, or has just created, answers that
 *   creation (200) and queues nothing.
 * - `GET /api/account/project-creation` answers the account's current or latest creation
 *   (`?id=` one creation) from the record, so a reload or a second tab sees the true state.
 *   Read-only.
 * - `DELETE /api/account/project-creation?id=` cancels the account's creation while Soldeck has not
 *   asked Google yet (it then ends "cancelled, nothing was created"); after that it answers 409.
 *
 * Nothing else is created in Google Cloud: no bucket, and no API is turned on.
 */
import type { Pool } from 'pg';
import type { ActorContext } from '../../../packages/core/src/actor';
import type { AccountAccessPort, GcpAccountHierarchy } from '../../../packages/core/src/gcp-permissions';
import {
  BILLING_LINK_PERMISSION, InvalidProjectCreation, missingPermissionReason, parseProjectCreationRequest,
  PROJECT_CREATE_PERMISSION, type ProjectCreationPort, type ProjectCreationRequest,
} from '../../../packages/core/src/project-creation';
import {
  advanceProjectCreation, cancelProjectCreation, ProjectCreationBusy, ProjectCreationNotCancellable,
  readProjectCreation as readCreationRecord, recentCreations, requestProjectCreation, stepProjectCreation, type ProjectCreationQueue, type ProjectCreationRun, type ProjectCreationTargets,
} from '../../../packages/db/src/project-creation';
import { isSignInRequiredError } from '@soldeck/gcp/gcp-user-credentials';
import { noteCreatedProject, readAccountHierarchy } from './account-discovery-api';
import { respond, type FailureStatus } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { readJsonBody } from './json-body';

export {
  NEW_PROJECT_ACCESS_PENDING, RECENT_CREATION_MS,
  type ProjectCreationError, type ProjectCreationRun, type ProjectCreationStep, type ProjectCreationTargets,
} from '../../../packages/db/src/project-creation';

/** How long the billing account names of the last options answer are remembered (for the summary and Activity). */
const BILLING_NAMES_TTL_MS = 30 * 60_000;

export const PROJECT_CREATION_RUNNING_CODE = 'project_creation_running';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ProjectCreationDependencies {
  pool: Pool;
  /** The queue the worker reads. Default: the web app's own. */
  boss?: ProjectCreationQueue;
  accounts: AccountAccessPort;
  creator: ProjectCreationPort;
  targets: (actor: ActorContext) => Promise<ProjectCreationTargets>;
  now?: () => number;
  /** How often the new project's access is asked for before Soldeck stops waiting (default 5). */
  accessAttempts?: number;
  /** Wait between two of those attempts (default 2 s). */
  accessRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ProjectParentOption {
  /** `organizations/123` or `folders/456`. */
  name: string;
  displayName: string;
  kind: 'organization' | 'folder';
  /** 0 for an organisation (or a folder whose parent the account cannot list). */
  depth: number;
  selectable: boolean;
  /** Why it is not selectable: "Your Google account doesn't have … in …". */
  reason: string | null;
}

export interface ProjectBillingOption {
  /** `billingAccounts/012345-6789AB-CDEF01`. */
  name: string;
  displayName: string;
  open: boolean;
  selectable: boolean;
  reason: string | null;
}

export interface ProjectCreationOptions {
  account: string;
  parents: ProjectParentOption[];
  /** True when the account sees no organisation: the only place is "No organisation". */
  noOrganization: boolean;
  billingAccounts: ProjectBillingOption[];
  /** Plain sentences about parts that could not be listed. */
  notes: string[];
  /**
   * The sentence of `notes` about billing accounts that could not be listed, or null when they
   * were. An empty `billingAccounts` with no note means the account really has none.
   */
  billingNote: string | null;
}

interface CreationMemory {
  billingNames: Map<string, { names: Map<string, string>; at: number }>;
  /** Creations whose new project was already handed to the discovery list. */
  noted: Set<string>;
  /** The dependencies each creation was requested with, for `waitForProjectCreation`. Filled only under tests. */
  requestedWith: Map<string, ProjectCreationDependencies>;
}

// Kept across development reloads, like the discovery check pass. Only caches: the record is in the database.
const holder = globalThis as typeof globalThis & { __soldeckProjectCreations?: CreationMemory };
function memory(): CreationMemory {
  return holder.__soldeckProjectCreations ??= { billingNames: new Map(), noted: new Set(), requestedWith: new Map() };
}

/** Forgets the in-memory caches (tests). The records stay in the database. */
export function resetProjectCreations(): void {
  holder.__soldeckProjectCreations = undefined;
}

function accountKey(account: string) {
  return account.trim().toLowerCase();
}

/**
 * Carries the account's running creation of `projectId` to its end in this process, as the worker
 * would, with the dependencies it was requested with (tests that run no worker).
 */
export async function waitForProjectCreation(account: string, projectId: string): Promise<void> {
  for (const [id, deps] of memory().requestedWith) {
    const { rows: [row] } = await deps.pool.query<{ organizationId: string; account: string; projectId: string; status: string }>(
      `SELECT organization_id AS "organizationId", account, project_id AS "projectId", status FROM project_creations WHERE id = $1`, [id]);
    if (!row || row.account !== accountKey(account) || row.projectId !== projectId) continue;
    memory().requestedWith.delete(id);
    if (row.status !== 'running') continue;
    const work = workDependencies(deps, row.account);
    const failures = new Map<string, number>();
    for (let round = 0; round < 100; round++) {
      const again = await stepProjectCreation(work, { organizationId: row.organizationId, creationId: id }, failures, { maxUnexpectedFailures: 3 });
      if (again === null) return;
    }
    throw new Error('The project creation did not finish.');
  }
}

/** What the worker step needs, from the web dependencies (tests that run no worker). */
function workDependencies(deps: ProjectCreationDependencies, account: string) {
  return {
    pool: deps.pool, creator: deps.creator, accounts: deps.accounts, targets: deps.targets,
    signedInAccount: async () => account,
    now: deps.now, sleep: deps.sleep, accessAttempts: deps.accessAttempts, accessRetryDelayMs: deps.accessRetryDelayMs,
  };
}

/** One step of a creation in this process (tests). */
export function advanceProjectCreationWith(deps: ProjectCreationDependencies, account: string, organizationId: string, id: string) {
  return advanceProjectCreation(workDependencies(deps, account), organizationId, id);
}

async function defaultDependencies(): Promise<ProjectCreationDependencies> {
  // A test must say what Google answers: the default would reach the real Google Cloud.
  if (process.env.VITEST === 'true') throw new Error('Tests of project creation must inject their dependencies.');
  const { getRuntime, getCloudTargets, getProjectCreationPort } = await import('./runtime');
  const { getAccountAccessPort } = await import('./google-session');
  const [{ pool, boss }, accounts] = await Promise.all([getRuntime(), getAccountAccessPort()]);
  return { pool, boss, accounts, creator: getProjectCreationPort(), targets: actor => getCloudTargets(actor) };
}

function parentOptions(hierarchy: GcpAccountHierarchy, allowed: Record<string, boolean | null>): ProjectParentOption[] {
  const option = (name: string, displayName: string, kind: ProjectParentOption['kind'], depth: number): ProjectParentOption => {
    const denied = allowed[name] === false;
    return {
      name, displayName, kind, depth, selectable: !denied,
      reason: denied ? missingPermissionReason(PROJECT_CREATE_PERMISSION, displayName) : null,
    };
  };
  const byName = (a: { displayName: string; name: string }, b: { displayName: string; name: string }) =>
    a.displayName.localeCompare(b.displayName) || a.name.localeCompare(b.name);
  const children = new Map<string, GcpAccountHierarchy['folders']>();
  for (const folder of hierarchy.folders) {
    children.set(folder.parent, [...(children.get(folder.parent) ?? []), folder]);
  }
  const options: ProjectParentOption[] = [];
  const placed = new Set<string>();
  const addFolders = (parent: string, depth: number) => {
    for (const folder of [...(children.get(parent) ?? [])].sort(byName)) {
      if (placed.has(folder.name)) continue;
      placed.add(folder.name);
      options.push(option(folder.name, folder.displayName, 'folder', depth));
      addFolders(folder.name, depth + 1);
    }
  };
  for (const organization of [...hierarchy.organizations].sort(byName)) {
    options.push(option(organization.name, organization.displayName, 'organization', 0));
    addFolders(organization.name, 1);
  }
  // Folders in an organisation (or under a folder) the account cannot list.
  const known = new Set([...hierarchy.organizations.map(org => org.name), ...hierarchy.folders.map(folder => folder.name)]);
  for (const folder of [...hierarchy.folders].sort(byName)) {
    if (placed.has(folder.name) || known.has(folder.parent)) continue;
    placed.add(folder.name);
    options.push(option(folder.name, folder.displayName, 'folder', 0));
    addFolders(folder.name, 1);
  }
  return options;
}

/** Where a new project can go and which billing accounts can be linked. Read-only. */
export async function readProjectCreationOptions(actor: ActorContext, deps: ProjectCreationDependencies): Promise<ProjectCreationOptions> {
  const account = actor.googleEmail ?? actor.actor;
  const [hierarchy, billing] = await Promise.all([
    readAccountHierarchy(deps, account),
    deps.creator.listBillingAccounts(),
  ]);
  const parents = [...hierarchy.organizations.map(org => org.name), ...hierarchy.folders.map(folder => folder.name)];
  const allowed = parents.length ? await deps.creator.canCreateProjectsIn(parents) : {};
  const billingAccounts = billing.accounts.map((entry): ProjectBillingOption => {
    const reason = !entry.open
      ? 'This billing account is closed, so it cannot be used.'
      : entry.canLink === false ? missingPermissionReason(BILLING_LINK_PERMISSION, entry.displayName) : null;
    return { name: entry.name, displayName: entry.displayName, open: entry.open, selectable: reason === null, reason };
  });
  memory().billingNames.set(accountKey(account), {
    names: new Map(billing.accounts.map(entry => [entry.name, entry.displayName])), at: deps.now?.() ?? Date.now(),
  });
  return {
    account,
    parents: parentOptions(hierarchy, allowed),
    noOrganization: hierarchy.organizations.length === 0,
    billingAccounts,
    notes: [...hierarchy.notes, ...(billing.note ? [billing.note] : [])],
    billingNote: billing.note,
  };
}

/** GCP project ids of stored targets this account cannot reach (only when no visible row shares the project id). */
async function hiddenProjectIdsOf(pool: Pool, actor: ActorContext): Promise<string[]> {
  const hidden = actor.hiddenCloudTargetIds;
  if (!hidden?.length) return [];
  const { rows } = await pool.query<{ projectId: string }>(
    `SELECT DISTINCT project_id AS "projectId" FROM cloud_targets
     WHERE organization_id = $1 AND id = ANY($2::uuid[])
       AND project_id NOT IN (
         SELECT project_id FROM cloud_targets
         WHERE organization_id = $1 AND NOT (id = ANY($2::uuid[]))
       )`,
    [actor.organizationId, [...hidden]],
  );
  return rows.map(row => row.projectId);
}

async function visibility(pool: Pool, actor: ActorContext) {
  return {
    hiddenCloudTargetIds: actor.hiddenCloudTargetIds ?? [],
    hiddenProjectIds: actor.hiddenCloudTargetIds?.length ? await hiddenProjectIdsOf(pool, actor) : [],
  };
}

function noteOnce(account: string, creation: ProjectCreationRun) {
  if (creation.status !== 'succeeded' || creation.project !== 'created' || memory().noted.has(creation.id)) return;
  memory().noted.add(creation.id);
  noteCreatedProject(account, {
    projectId: creation.projectId, projectNumber: null, displayName: creation.displayName, parent: creation.parent,
  }, creation.finishedAt ? Date.parse(creation.finishedAt) : Date.now());
}

/**
 * Hands the projects the worker created for this account in the last 15 minutes to the discovery
 * list (in memory), so the list shows them in their place before Google's search lists them, even
 * when no browser followed the creation. Read-only.
 */
export async function noteRecentlyCreatedProjects(pool: Pool, actor: ActorContext): Promise<void> {
  const account = actor.googleEmail ?? actor.actor;
  for (const creation of await recentCreations(pool, { organizationId: actor.organizationId, account }, await visibility(pool, actor))) {
    noteOnce(account, creation);
  }
}

/**
 * The account's creation `id`, else its running creation, else its latest one finished in the last
 * 15 minutes. Read-only: it writes nothing to the database. A new project the worker created is
 * handed to the discovery list once (in memory), so it shows before Google's search lists it.
 */
export async function readProjectCreation(pool: Pool, actor: ActorContext, options: { id?: string | null; now?: number } = {}) {
  const account = actor.googleEmail ?? actor.actor;
  const creation = await readCreationRecord(pool, { organizationId: actor.organizationId, account },
    { ...options, ...await visibility(pool, actor) });
  if (creation) noteOnce(account, creation);
  return creation;
}

async function names(deps: ProjectCreationDependencies, account: string, request: ProjectCreationRequest) {
  let parentName = request.parent ?? 'No organisation';
  if (request.parent) {
    const hierarchy = await readAccountHierarchy(deps, account).catch(() => null);
    parentName = hierarchy?.organizations.find(org => org.name === request.parent)?.displayName
      ?? hierarchy?.folders.find(folder => folder.name === request.parent)?.displayName
      ?? request.parent;
  }
  const known = memory().billingNames.get(accountKey(account));
  const fresh = known && (deps.now?.() ?? Date.now()) - known.at < BILLING_NAMES_TTL_MS ? known.names : null;
  return { parentName, billingAccountName: request.billingAccount ? fresh?.get(request.billingAccount) ?? request.billingAccount : null };
}

export interface StartedProjectCreation {
  run: ProjectCreationRun;
  /** False when a creation of this project ID was already running or just done: nothing was queued. */
  started: boolean;
}

/**
 * Records the creation and queues it for the worker, unless the same account is already creating
 * (or has just created) a project with this ID: then that creation is answered and nothing is queued.
 */
export async function startProjectCreation(
  actor: ActorContext, deps: ProjectCreationDependencies, request: ProjectCreationRequest,
): Promise<StartedProjectCreation> {
  const account = actor.googleEmail ?? actor.actor;
  const boss = deps.boss ?? (await (await import('./runtime')).getRuntime()).boss;
  const started = await requestProjectCreation(deps.pool, boss, { organizationId: actor.organizationId, account },
    { ...request, ...await names(deps, account, request) }, await visibility(deps.pool, actor));
  // Test scaffolding only: the web app never carries a creation itself, so nothing is kept otherwise.
  if (started.started && process.env.VITEST === 'true') memory().requestedWith.set(started.run.id, deps);
  return started;
}

function projectCreationErrors(error: unknown): Response | null {
  if (isSignInRequiredError(error)) {
    return jsonNoStore({ error: (error as Error).message, code: 'sign_in_required' }, { status: 401 });
  }
  if (error instanceof InvalidProjectCreation) {
    return jsonNoStore({ error: error.message, ...(error.field ? { field: error.field } : {}) }, { status: 400 });
  }
  if (error instanceof ProjectCreationBusy) {
    return jsonNoStore({ error: error.message, code: PROJECT_CREATION_RUNNING_CODE, field: 'projectId' }, { status: 409 });
  }
  if (error instanceof ProjectCreationNotCancellable) {
    return jsonNoStore({ error: error.message, code: error.code }, { status: 409 });
  }
  return null;
}

function answer(run: () => Promise<Response>, failure: string, failureStatus?: FailureStatus) {
  return respond(run, { failure, failureStatus, errors: projectCreationErrors });
}

export function projectCreationRoutes(load?: () => Promise<ProjectCreationDependencies>) {
  const dependencies = () => (load ?? defaultDependencies)();
  return {
    /** `GET /api/account/project-creation/options` */
    OPTIONS_GET(request: Request) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        return jsonNoStore(await readProjectCreationOptions(actor, await dependencies()));
      }, 'Soldeck could not ask Google Cloud where a project can be created. Try again in a minute.', 503);
    },
    /** `GET /api/account/project-creation` (`?id=` one creation) */
    GET(request: Request) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        const id = new URL(request.url).searchParams.get('id');
        if (id !== null && !UUID.test(id)) {
          return jsonNoStore({ error: 'Creation not found.' }, { status: 404 });
        }
        const pool = load ? (await load()).pool : (await (await import('./runtime')).getRuntime()).pool;
        const creation = await readProjectCreation(pool, actor, { id });
        if (id !== null && !creation) return jsonNoStore({ error: 'Creation not found.' }, { status: 404 });
        return jsonNoStore({ creation });
      }, 'Soldeck could not read the project creation. Try again.');
    },
    /** `DELETE /api/account/project-creation?id=` */
    DELETE(request: Request) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        // The dependencies first, so a route that cannot load them fails here and not on its own checks.
        const { pool } = await dependencies();
        const id = new URL(request.url).searchParams.get('id');
        if (id === null) return jsonNoStore({ error: 'Say which creation to cancel: ?id=<the creation id>.' }, { status: 400 });
        if (!UUID.test(id)) return jsonNoStore({ error: 'Creation not found.' }, { status: 404 });
        const creation = await cancelProjectCreation(pool, { organizationId: actor.organizationId, account: actor.googleEmail ?? actor.actor },
          id, await visibility(pool, actor));
        if (!creation) return jsonNoStore({ error: 'Creation not found.' }, { status: 404 });
        return jsonNoStore({ creation });
      }, 'Soldeck could not cancel the project creation. Try again.');
    },
    /** `POST /api/account/project-creation` */
    POST(request: Request) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return jsonNoStore({ error: 'Send the new project as JSON.' }, { status: 415 });
        }
        const input = parseProjectCreationRequest(await readJsonBody(request));
        const started = await startProjectCreation(actor, await dependencies(), input);
        return jsonNoStore({ creation: started.run }, { status: started.started ? 202 : 200 });
      }, 'Soldeck could not start creating the project. Check your project list before you try again.');
    },
  };
}
