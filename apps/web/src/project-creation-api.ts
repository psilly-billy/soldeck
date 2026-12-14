/**
 * "Create project" (round 20): a new Google Cloud project, created as the signed-in Google account.
 *
 * - `GET /api/account/project-creation/options` answers where the project can go (the account's
 *   organisations and folders, each with whether the account holds
 *   `resourcemanager.projects.create` there) and which billing accounts it can link
 *   (`billing.resourceAssociate`). Read-only. An option is not selectable only when Google would
 *   refuse it; a check that failed leaves the option selectable and Google decides.
 * - `POST /api/account/project-creation` asks Google to create the project
 *   (`{ displayName, projectId, parent, billingAccount, defaultRegion }`, JSON only). Google's
 *   answer to that first call is this request's answer (201/202, or Google's refusal). The rest runs
 *   on the server: waiting for Google to finish, linking the billing account when one was chosen,
 *   and adding the project to Soldeck as a Cloud Target.
 * - `GET /api/account/project-creation` answers the account's current or latest creation
 *   (`?id=` one creation), so a reload or a second tab sees the progress and the result.
 *
 * The server owns the run. It is kept in memory on `globalThis` (like the discovery check pass), by
 * account and project ID: a second POST for a project ID that is being created, or was just
 * created, answers the same run and asks Google nothing. The durable record is the Audit Log entry.
 *
 * Nothing else is created in Google Cloud: no bucket, and no API is turned on.
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { ActorContext } from '../../../packages/core/src/actor';
import type { AccountAccessPort, GcpAccountHierarchy } from '../../../packages/core/src/gcp-permissions';
import { GCP_PERMISSION_DENIED_CODE } from '../../../packages/core/src/gcp-permissions';
import {
  BILLING_LINK_PERMISSION, InvalidProjectCreation, isProjectCreationRefused, missingPermissionReason,
  parseProjectCreationRequest, PROJECT_CREATE_PERMISSION, PROJECT_ID_OWNED_MESSAGE, soldeckNameForNewProject,
  type ProjectCreationField, type ProjectCreationPort, type ProjectCreationRefusalKind, type ProjectCreationRequest,
} from '../../../packages/core/src/project-creation';
import { resolveProjectAccess, upsertProjectAccess } from '../../../packages/db/src/account-access';
import { recordProjectCreation, type ProjectCreationOutcome } from '../../../packages/db/src/project-creation';
import { isSignInRequiredError } from '../../worker/src/gcp-user-credentials';
import { noteCreatedProject, readAccountHierarchy } from './account-discovery-api';
import { respond, type FailureStatus } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { readJsonBody } from './json-body';

/** A finished creation is still answered by `GET /api/account/project-creation` for this long. */
export const RECENT_CREATION_MS = 15 * 60_000;
/** Finished creations are forgotten after this long. */
const FORGET_CREATION_MS = 60 * 60_000;
/** How long the billing account names of the last options answer are remembered (for the summary and Activity). */
const BILLING_NAMES_TTL_MS = 30 * 60_000;

export const PROJECT_ID_TAKEN_CODE = 'project_id_taken';
export const PROJECT_CREATION_REFUSED_CODE = 'project_creation_refused';
export const NEW_PROJECT_ACCESS_PENDING =
  'Google is still setting up this new project. Soldeck will check what your account can do again in a minute.';

interface RegisteredTarget { id: string }

/** The part of the Cloud Targets service a creation uses: the same path as choosing an existing project. */
export interface ProjectCreationTargets {
  register(input: { projectId: string; displayName: string; defaultRegion: string }): Promise<RegisteredTarget>;
  /** Queues the read-only connection check. */
  verify(cloudTargetId: string): Promise<void>;
}

export interface ProjectCreationDependencies {
  pool: Pool;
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
}

export type ProjectCreationStep = 'creating' | 'linking_billing' | 'adding';

export interface ProjectCreationError {
  message: string;
  kind: ProjectCreationRefusalKind | 'sign_in_required' | 'failed';
  field: ProjectCreationField | null;
}

/** One creation, as the browser sees it. */
export interface ProjectCreationRun {
  id: string;
  projectId: string;
  displayName: string;
  parent: string | null;
  /** The organisation's or folder's name, or "No organisation". */
  parentName: string;
  billingAccount: string | null;
  billingAccountName: string | null;
  status: 'running' | 'succeeded' | 'failed';
  step: ProjectCreationStep;
  /** `none`: no billing account was chosen. `pending`: not linked yet. */
  billing: 'none' | 'pending' | 'linked' | 'not_linked';
  /** Google's reason when the billing account could not be linked. */
  billingReason: string | null;
  error: ProjectCreationError | null;
  /** The new Cloud Target, once the project was added to Soldeck. */
  cloudTargetId: string | null;
  /** Something the user should know about a creation that succeeded. */
  note: string | null;
  startedAt: string;
  finishedAt: string | null;
}

interface StoredRun extends ProjectCreationRun {
  account: string;
  /** The refusal was this run's own POST answer: it is not offered again as "the latest creation". */
  answered: boolean;
  promise: Promise<void> | null;
}

interface CreationMemory {
  runs: Map<string, StoredRun>;
  billingNames: Map<string, { names: Map<string, string>; at: number }>;
}

// Kept across development reloads, like the discovery check pass.
const holder = globalThis as typeof globalThis & { __soldeckProjectCreations?: CreationMemory };
function memory(): CreationMemory {
  return holder.__soldeckProjectCreations ??= { runs: new Map(), billingNames: new Map() };
}

/** Forgets every creation (tests). */
export function resetProjectCreations(): void {
  holder.__soldeckProjectCreations = undefined;
}

function accountKey(account: string) {
  return account.trim().toLowerCase();
}

function runKey(account: string, projectId: string) {
  return `${accountKey(account)}\n${projectId}`;
}

function publicRun(run: StoredRun): ProjectCreationRun {
  const { account: _account, answered: _answered, promise: _promise, ...rest } = run;
  return { ...rest };
}

/** Waits for the account's creation of `projectId` to finish (tests). */
export async function waitForProjectCreation(account: string, projectId: string): Promise<void> {
  await memory().runs.get(runKey(account, projectId))?.promise;
}

async function defaultDependencies(): Promise<ProjectCreationDependencies> {
  // A test must say what Google answers: the default would reach the real Google Cloud.
  if (process.env.VITEST === 'true') throw new Error('Tests of project creation must inject their dependencies.');
  const { getRuntime, getCloudTargets, getProjectCreationPort } = await import('./runtime');
  const { getAccountAccessPort } = await import('./google-session');
  const [{ pool }, accounts] = await Promise.all([getRuntime(), getAccountAccessPort()]);
  return { pool, accounts, creator: getProjectCreationPort(), targets: actor => getCloudTargets(actor) };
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
  };
}

function prune(now: number) {
  const store = memory();
  for (const [key, run] of store.runs) {
    if (run.status !== 'running' && run.finishedAt && now - Date.parse(run.finishedAt) > FORGET_CREATION_MS) store.runs.delete(key);
  }
}

function isHiddenRun(
  run: Pick<StoredRun, 'cloudTargetId' | 'projectId'>,
  actor: Pick<ActorContext, 'hiddenCloudTargetIds'>,
  hiddenProjectIds?: ReadonlySet<string>,
): boolean {
  if (run.cloudTargetId && actor.hiddenCloudTargetIds?.includes(run.cloudTargetId)) return true;
  if (hiddenProjectIds?.has(run.projectId)) return true;
  return false;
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

/** The account's running creation, else its latest one finished in the last 15 minutes; `id` names one. */
export function readProjectCreation(
  actor: ActorContext,
  options: { id?: string | null; now?: number; hiddenProjectIds?: readonly string[] } = {},
): ProjectCreationRun | null {
  const account = accountKey(actor.googleEmail ?? actor.actor);
  const now = options.now ?? Date.now();
  prune(now);
  const hiddenProjects = options.hiddenProjectIds?.length ? new Set(options.hiddenProjectIds) : undefined;
  const mine = [...memory().runs.values()].filter(
    run => run.account === account && !isHiddenRun(run, actor, hiddenProjects),
  );
  if (options.id) {
    const run = mine.find(entry => entry.id === options.id);
    return run ? publicRun(run) : null;
  }
  const running = mine.filter(run => run.status === 'running').sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  if (running) return publicRun(running);
  const latest = mine
    .filter(run => !run.answered && run.finishedAt && now - Date.parse(run.finishedAt) < RECENT_CREATION_MS)
    .sort((a, b) => b.finishedAt!.localeCompare(a.finishedAt!))[0];
  return latest ? publicRun(latest) : null;
}

function errorOf(error: unknown): ProjectCreationError {
  if (isProjectCreationRefused(error)) return { message: error.message, kind: error.kind, field: error.field ?? null };
  if (isSignInRequiredError(error)) return { message: (error as Error).message, kind: 'sign_in_required', field: null };
  return { message: 'Soldeck could not finish creating the project. Check your project list before you try again.', kind: 'failed', field: null };
}

function auditOutcomeFor(error: ProjectCreationError): ProjectCreationOutcome | null {
  if (error.kind === 'sign_in_required' || error.kind === 'failed') return null;
  // Google gave no answer, or not in time: Soldeck does not know whether the project exists.
  return error.kind === 'timeout' || error.kind === 'unavailable' ? 'unknown' : 'refused';
}

interface RunContext {
  actor: ActorContext;
  account: string;
  deps: ProjectCreationDependencies;
  request: ProjectCreationRequest;
}

function finish(run: StoredRun, deps: ProjectCreationDependencies, status: 'succeeded' | 'failed') {
  run.status = status;
  run.finishedAt = new Date(deps.now?.() ?? Date.now()).toISOString();
}

async function audit(context: RunContext, run: StoredRun, outcome: ProjectCreationOutcome, reason: string | null) {
  try {
    await recordProjectCreation(context.deps.pool, {
      organizationId: context.actor.organizationId,
      actor: context.account,
      outcome,
      cloudTargetId: run.cloudTargetId,
      projectId: run.projectId,
      name: run.displayName,
      parent: run.parent,
      billingAccount: run.billingAccount,
      billingLinked: run.billing === 'linked',
      reason,
    });
  } catch {
    // The Activity entry could not be written. The creation itself is not undone or reported as failed.
  }
}

/** Google refused, or could not be asked: the run ends with Google's reason, and Activity records it. */
async function fail(context: RunContext, run: StoredRun, error: unknown) {
  let failure = errorOf(error);
  if (failure.kind === 'id_taken') {
    // The ID may be taken by a project of this very account (for example one created a moment ago).
    const own = await context.deps.creator.accountHasProject(run.projectId).catch(() => false);
    if (own) failure = { ...failure, message: PROJECT_ID_OWNED_MESSAGE };
  }
  if (failure.kind === 'permission' && !failure.field && run.parent) failure = { ...failure, field: 'parent' };
  run.error = failure;
  const outcome = auditOutcomeFor(failure);
  if (outcome) await audit(context, run, outcome, failure.message);
  finish(run, context.deps, 'failed');
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * What the account can do in the new project. Google can take a few seconds before a new project
 * answers `testIamPermissions`, so this asks a few times; an answer that is still empty is stored
 * as "not known yet" (nothing is disabled, and it is asked again in a minute).
 */
async function checkNewProjectAccess(context: RunContext, projectId: string) {
  const { deps, account } = context;
  const attempts = Math.max(1, deps.accessAttempts ?? 5);
  for (let attempt = 1; ; attempt++) {
    const access = await resolveProjectAccess(deps.pool, deps.accounts, account, projectId, { refresh: true });
    if (!access.error && access.level !== 'none') return;
    if (attempt >= attempts) {
      if (!access.error) {
        await upsertProjectAccess(deps.pool, { ...access, account: accountKey(account), error: NEW_PROJECT_ACCESS_PENDING });
      }
      return;
    }
    await (deps.sleep ?? defaultSleep)(deps.accessRetryDelayMs ?? 2_000);
  }
}

/** Everything after Google accepted the request: wait, link billing, add the project to Soldeck. */
async function continueRun(context: RunContext, run: StoredRun, operation: { name: string; done: boolean }) {
  const { deps, request, account, actor } = context;
  try {
    await deps.creator.waitForProject(operation);
  } catch (error) {
    await fail(context, run, error);
    return;
  }

  // From here on the project exists. Whatever happens next, it is never reported as "not created".
  try {
    if (request.billingAccount) {
      run.step = 'linking_billing';
      try {
        await deps.creator.linkBillingAccount(request.projectId, request.billingAccount);
        run.billing = 'linked';
      } catch (error) {
        run.billing = 'not_linked';
        run.billingReason = isProjectCreationRefused(error) || isSignInRequiredError(error)
          ? (error as Error).message
          : 'Soldeck could not ask Google Cloud to link the billing account.';
      }
    }

    run.step = 'adding';
    noteCreatedProject(account, {
      projectId: request.projectId, projectNumber: null, displayName: request.displayName, parent: request.parent,
    }, deps.now?.() ?? Date.now());
    let targets: ProjectCreationTargets | null = null;
    try {
      targets = await deps.targets(actor);
      const target = await targets.register({
        projectId: request.projectId,
        displayName: soldeckNameForNewProject(request.displayName, request.projectId),
        defaultRegion: request.defaultRegion,
      });
      run.cloudTargetId = target.id;
    } catch {
      run.note = 'The project was created, but Soldeck could not add it. Choose it from the list of projects.';
    }
    await audit(context, run, run.billing === 'not_linked' ? 'partial' : 'succeeded', run.billingReason);
    if (run.cloudTargetId && targets) {
      await checkNewProjectAccess(context, request.projectId).catch(() => undefined);
      // Kept on purpose: `register` already queued a check, but it started before
      // `checkNewProjectAccess`, while a brand-new project's permissions are still spreading, and
      // often fails. When that first check has ended, this asks again; while it still runs, this
      // does nothing (`verify` is a no-op during a check).
      await targets.verify(run.cloudTargetId).catch(() => undefined);
    }
  } catch {
    run.note ??= 'The project was created, but Soldeck could not finish adding it. Choose it from the list of projects.';
  }
  finish(run, deps, 'succeeded');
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
  /** False when a creation of this project ID was already running or done: Google was asked nothing. */
  started: boolean;
  /** The refusal of the first call to Google, when it refused at once. */
  refusal: ProjectCreationError | null;
  /** Set when the sign-in ended: the caller answers 401 `sign_in_required`. */
  signInRequired: Error | null;
}

/**
 * Starts creating the project, unless the same account is already creating (or has just created)
 * a project with this ID: then that run is answered and Google is asked nothing.
 */
export async function startProjectCreation(
  actor: ActorContext, deps: ProjectCreationDependencies, request: ProjectCreationRequest,
): Promise<StartedProjectCreation> {
  const account = actor.googleEmail ?? actor.actor;
  const key = runKey(account, request.projectId);
  const store = memory();
  const now = deps.now?.() ?? Date.now();
  prune(now);
  const existing = store.runs.get(key);
  if (existing && existing.status !== 'failed') {
    const hiddenProjects = actor.hiddenCloudTargetIds?.length
      ? new Set(await hiddenProjectIdsOf(deps.pool, actor))
      : undefined;
    if (!isHiddenRun(existing, actor, hiddenProjects)) {
      return { run: publicRun(existing), started: false, refusal: null, signInRequired: null };
    }
  }

  // Registered before anything is awaited, so a double click or a repeated POST finds it.
  const run: StoredRun = {
    id: randomUUID(), account: accountKey(account),
    projectId: request.projectId, displayName: request.displayName,
    parent: request.parent, parentName: request.parent ?? 'No organisation',
    billingAccount: request.billingAccount, billingAccountName: request.billingAccount,
    status: 'running', step: 'creating',
    billing: request.billingAccount ? 'pending' : 'none', billingReason: null,
    error: null, cloudTargetId: null, note: null,
    startedAt: new Date(now).toISOString(), finishedAt: null,
    answered: false, promise: null,
  };
  store.runs.set(key, run);
  const context: RunContext = { actor, account, deps, request };

  let release!: () => void;
  run.promise = new Promise<void>(resolve => { release = resolve; });
  try {
    Object.assign(run, await names(deps, account, request));
    const operation = await deps.creator.requestProject({
      projectId: request.projectId, displayName: request.displayName, parent: request.parent,
    });
    run.promise = continueRun(context, run, operation).catch(() => {
      if (run.status === 'running') finish(run, deps, run.cloudTargetId ? 'succeeded' : 'failed');
    });
    release();
    return { run: publicRun(run), started: true, refusal: null, signInRequired: null };
  } catch (error) {
    run.answered = true;
    await fail(context, run, error);
    release();
    return {
      run: publicRun(run), started: true, refusal: run.error,
      signInRequired: isSignInRequiredError(error) ? error as Error : null,
    };
  }
}

function refusalStatus(error: ProjectCreationError): number {
  switch (error.kind) {
    case 'id_taken': return 409;
    case 'permission':
    case 'org_policy': return 403;
    case 'quota': return 429;
    case 'unavailable': return 503;
    case 'timeout': return 504;
    case 'invalid': return 400;
    default: return 502;
  }
}

function refusalCode(error: ProjectCreationError): string {
  if (error.kind === 'id_taken') return PROJECT_ID_TAKEN_CODE;
  // The browser shows a `gcp_permission_denied` message exactly as sent (apps/web/src/lib/api.ts).
  if (error.kind === 'permission') return GCP_PERMISSION_DENIED_CODE;
  return PROJECT_CREATION_REFUSED_CODE;
}

function projectCreationErrors(error: unknown): Response | null {
  if (isSignInRequiredError(error)) {
    return jsonNoStore({ error: (error as Error).message, code: 'sign_in_required' }, { status: 401 });
  }
  if (error instanceof InvalidProjectCreation) {
    return jsonNoStore({ error: error.message, ...(error.field ? { field: error.field } : {}) }, { status: 400 });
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
        if (id !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
          return jsonNoStore({ error: 'Creation not found.' }, { status: 404 });
        }
        let hiddenProjectIds: string[] | undefined;
        if (actor.hiddenCloudTargetIds?.length) {
          const pool = load ? (await load()).pool : (await (await import('./runtime')).getRuntime()).pool;
          hiddenProjectIds = await hiddenProjectIdsOf(pool, actor);
        }
        const creation = readProjectCreation(actor, { id, hiddenProjectIds });
        if (id !== null && !creation) return jsonNoStore({ error: 'Creation not found.' }, { status: 404 });
        return jsonNoStore({ creation });
      }, 'Soldeck could not read the project creation. Try again.');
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
        if (started.signInRequired) {
          return jsonNoStore({ error: started.signInRequired.message, code: 'sign_in_required' }, { status: 401 });
        }
        if (started.refusal) {
          return jsonNoStore({
            error: started.refusal.message,
            code: refusalCode(started.refusal),
            kind: started.refusal.kind,
            ...(started.refusal.field ? { field: started.refusal.field } : {}),
            creation: started.run,
          }, { status: refusalStatus(started.refusal) });
        }
        return jsonNoStore({ creation: started.run }, { status: started.started ? 202 : 200 });
      }, 'Soldeck could not start creating the project. Check your project list before you try again.');
    },
  };
}
