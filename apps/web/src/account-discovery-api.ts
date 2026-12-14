/**
 * What the signed-in Google account can see and do (round 17), read-only.
 *
 * - `GET /api/account/discovery` answers the account, its organisations, folders and every project
 *   it can see, each with the last known access check (`GcpProjectAccess`), whether Soldeck already
 *   manages it, the summary counts, and the progress of the current check pass.
 * - `POST /api/account/discovery/check` starts (or, while one runs, continues) a background pass that
 *   asks Google what the account can do in each project, a few projects at a time, and stores every
 *   answer as it arrives (`account_project_access`), so the page fills in progressively. It checks
 *   projects with no answer or an answer older than 15 minutes; `?refresh=1` re-checks every project
 *   and lists the projects again. One pass at a time per account.
 *
 * Nothing here changes anything in Google Cloud.
 */
import type { Pool } from 'pg';
import type { ActorContext } from '../../../packages/core/src/actor';
import {
  summarizeAccountAccess, type AccountAccessPort, type GcpAccountHierarchy, type GcpAccountProject, type GcpProjectAccess,
} from '../../../packages/core/src/gcp-permissions';
import { isProjectAccessFresh, listProjectAccess, upsertProjectAccess } from '../../../packages/db/src/account-access';
import { checkProjects } from '../../worker/src/gcp-account-access';
import { isSignInRequiredError } from '../../worker/src/gcp-user-credentials';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { getAccountAccessPort } from './google-session';
import { refreshProjectReach } from './project-scope';

/** How long the list of organisations, folders and projects is reused before Google is asked again. */
export const HIERARCHY_TTL_MS = 5 * 60_000;
/** How long a project created from Soldeck is listed even when Google's search does not show it yet. */
export const CREATED_PROJECT_TTL_MS = 15 * 60_000;
/** Projects checked at the same time in one pass. */
export const DISCOVERY_CONCURRENCY = 4;

export interface ManagedTarget {
  id: string;
  projectId: string;
  displayName: string;
  status: string;
}

export interface AccountDiscoveryDependencies {
  pool: Pool;
  accounts: AccountAccessPort;
  /** The Organization's connected projects. */
  listTargets: (actor: ActorContext) => Promise<ManagedTarget[]>;
  /** Hands projects the worker created for this account to the list (in memory) before Google's search shows them. Read-only. */
  noteCreatedProjects?: (actor: ActorContext) => Promise<void>;
  now?: () => number;
}

export interface DiscoveredProject extends GcpAccountProject {
  /** The last access check, or null when it has not been checked yet. */
  access: GcpProjectAccess | null;
  /** Soldeck's connected project for it, or null when Soldeck does not manage it. */
  managed: { cloudTargetId: string; name: string; status: string } | null;
  /** A managed project Google no longer lists for this account. */
  missing?: boolean;
}

export interface DiscoveryCheckProgress {
  running: boolean;
  checked: number;
  total: number;
  startedAt: string | null;
  finishedAt: string | null;
  /** Why the pass stopped early, in plain words. */
  error: string | null;
}

export interface AccountDiscovery {
  account: string;
  organizations: GcpAccountHierarchy['organizations'];
  folders: GcpAccountHierarchy['folders'];
  projects: DiscoveredProject[];
  /** True when the account sees no organisation: its projects belong to the account directly. */
  noOrganization: boolean;
  notes: string[];
  /** Counts over the projects checked so far. */
  summary: ReturnType<typeof summarizeAccountAccess> & { unchecked: number };
  check: DiscoveryCheckProgress;
  listedAt: string;
}

interface Pass extends DiscoveryCheckProgress {
  promise: Promise<void> | null;
}

interface DiscoveryMemory {
  hierarchies: Map<string, { hierarchy: GcpAccountHierarchy; at: number }>;
  hierarchyLoads: Map<string, Promise<{ hierarchy: GcpAccountHierarchy; at: number }>>;
  passes: Map<string, Pass>;
  /** Projects just created from Soldeck, per account: Google's search can take a while to list them. */
  created?: Map<string, { project: GcpAccountProject; at: number }[]>;
}

// Kept across development reloads, like the runtime.
const holder = globalThis as typeof globalThis & { __soldeckAccountDiscovery?: DiscoveryMemory };
function memory(): DiscoveryMemory {
  return holder.__soldeckAccountDiscovery ??= { hierarchies: new Map(), hierarchyLoads: new Map(), passes: new Map() };
}

/** Forgets cached project lists and passes (tests, and after a sign-in as another account). */
export function resetAccountDiscovery(): void {
  holder.__soldeckAccountDiscovery = undefined;
}

let overrideDependencies: (() => Promise<AccountDiscoveryDependencies>) | null = null;

/** Tests: where discovery reads from. `null` restores the default. */
export function setAccountDiscoveryDependencies(load: (() => Promise<AccountDiscoveryDependencies>) | null): void {
  overrideDependencies = load;
}

async function defaultDependencies(): Promise<AccountDiscoveryDependencies> {
  const { getRuntime, getCloudTargets } = await import('./runtime');
  const [{ pool }, accounts, { noteRecentlyCreatedProjects }] = await Promise.all([getRuntime(), getAccountAccessPort(), import('./project-creation-api')]);
  return {
    pool, accounts,
    noteCreatedProjects: actor => noteRecentlyCreatedProjects(pool, actor),
    listTargets: async actor => (await (await getCloudTargets(actor)).list())
      .map(target => ({ id: target.id, projectId: target.projectId, displayName: target.displayName, status: target.status })),
  };
}

function accountKey(account: string) {
  return account.trim().toLowerCase();
}

/**
 * A project Soldeck just created for the account (round 20). The cached list of projects is
 * forgotten, and until Google's search lists the project it is added to the answer, so it is
 * neither hidden nor shown as "Google no longer lists this project".
 */
export function noteCreatedProject(account: string, project: GcpAccountProject, now = Date.now()): void {
  const key = accountKey(account);
  const store = memory();
  store.hierarchies.delete(key);
  const created: NonNullable<DiscoveryMemory['created']> = store.created ??= new Map();
  const recent = (created.get(key) ?? []).filter(entry => entry.project.projectId !== project.projectId && now - entry.at < CREATED_PROJECT_TTL_MS);
  created.set(key, [...recent, { project: { ...project }, at: now }]);
}

function recentlyCreated(key: string, now: number): GcpAccountProject[] {
  return (memory().created?.get(key) ?? []).filter(entry => now - entry.at < CREATED_PROJECT_TTL_MS).map(entry => entry.project);
}

/** GCP project ids of stored targets this account cannot reach (only when no visible row shares the project id). */
async function hiddenProjectIdsOf(pool: Pool, actor: ActorContext): Promise<Set<string>> {
  const hidden = actor.hiddenCloudTargetIds;
  if (!hidden?.length) return new Set();
  const { rows } = await pool.query<{ projectId: string }>(
    `SELECT DISTINCT project_id AS "projectId" FROM cloud_targets
     WHERE organization_id = $1 AND id = ANY($2::uuid[])
       AND project_id NOT IN (
         SELECT project_id FROM cloud_targets
         WHERE organization_id = $1 AND NOT (id = ANY($2::uuid[]))
       )`,
    [actor.organizationId, [...hidden]],
  );
  return new Set(rows.map(row => row.projectId));
}

/** The account's organisations, folders and projects, from the same short-lived cache as discovery. */
export async function readAccountHierarchy(
  deps: Pick<AccountDiscoveryDependencies, 'accounts' | 'now'>, account: string, options: { refresh?: boolean } = {},
): Promise<GcpAccountHierarchy> {
  return (await loadHierarchy(deps, account, options.refresh === true)).hierarchy;
}

async function loadHierarchy(deps: Pick<AccountDiscoveryDependencies, 'accounts' | 'now'>, account: string, refresh: boolean) {
  const key = accountKey(account);
  const now = deps.now?.() ?? Date.now();
  const store = memory();
  const cached = store.hierarchies.get(key);
  if (!refresh && cached && now - cached.at < HIERARCHY_TTL_MS) return cached;
  const running = store.hierarchyLoads.get(key);
  if (running) return running;
  const load = deps.accounts.listHierarchy().then(hierarchy => {
    const entry = { hierarchy, at: deps.now?.() ?? Date.now() };
    memory().hierarchies.set(key, entry);
    return entry;
  }).finally(() => memory().hierarchyLoads.delete(key));
  store.hierarchyLoads.set(key, load);
  return load;
}

function progressOf(pass: Pass | undefined): DiscoveryCheckProgress {
  if (!pass) return { running: false, checked: 0, total: 0, startedAt: null, finishedAt: null, error: null };
  const { promise: _promise, ...progress } = pass;
  return { ...progress };
}

/** The discovery answer: hierarchy, cached access per project, managed projects and progress. */
export async function readAccountDiscovery(
  actor: ActorContext,
  deps: AccountDiscoveryDependencies,
  options: { refresh?: boolean } = {},
): Promise<AccountDiscovery> {
  const account = actor.googleEmail ?? actor.actor;
  const key = accountKey(account);
  // A project the worker created while no browser followed it shows in its place, not as "missing".
  await deps.noteCreatedProjects?.(actor);
  const [{ hierarchy, at }, cachedAccess, targets, hiddenProjects] = await Promise.all([
    loadHierarchy(deps, account, options.refresh === true),
    listProjectAccess(deps.pool, account),
    deps.listTargets(actor),
    hiddenProjectIdsOf(deps.pool, actor),
  ]);
  const managedByProject = new Map(targets.map(target => [target.projectId, target]));
  const accessByProject = new Map(cachedAccess.map(access => [access.projectId, access]));

  const listed = new Set<string>();
  const projects: DiscoveredProject[] = [];
  const describe = (project: GcpAccountProject, missing = false): DiscoveredProject => {
    const target = managedByProject.get(project.projectId);
    return {
      ...project,
      access: accessByProject.get(project.projectId) ?? null,
      managed: target ? { cloudTargetId: target.id, name: target.displayName || target.projectId, status: target.status } : null,
      ...(missing ? { missing: true } : {}),
    };
  };
  for (const project of hierarchy.projects) {
    if (hiddenProjects.has(project.projectId) || listed.has(project.projectId)) continue;
    listed.add(project.projectId);
    projects.push(describe(project));
  }
  // Created from Soldeck a moment ago and not in Google's search yet.
  for (const project of recentlyCreated(key, deps.now?.() ?? Date.now())) {
    if (hiddenProjects.has(project.projectId) || listed.has(project.projectId)) continue;
    listed.add(project.projectId);
    projects.push(describe(project));
  }
  for (const target of targets) {
    if (hiddenProjects.has(target.projectId) || listed.has(target.projectId)) continue;
    listed.add(target.projectId);
    projects.push(describe({ projectId: target.projectId, projectNumber: null, displayName: target.displayName || target.projectId, parent: null }, true));
  }

  const checked = projects.flatMap(project => project.access ? [project.access] : []);
  return {
    account,
    organizations: hierarchy.organizations,
    folders: hierarchy.folders,
    projects,
    noOrganization: hierarchy.organizations.length === 0,
    notes: hierarchy.notes,
    summary: { ...summarizeAccountAccess(checked), unchecked: projects.length - checked.length },
    check: progressOf(memory().passes.get(key)),
    listedAt: new Date(at).toISOString(),
  };
}

/**
 * Starts a check pass for the account, unless one is running (then that one continues). Checks the
 * projects with no answer or a stale one; `refresh` checks them all.
 */
export async function startDiscoveryCheck(
  actor: ActorContext,
  deps: AccountDiscoveryDependencies,
  options: { refresh?: boolean } = {},
): Promise<AccountDiscovery> {
  const account = actor.googleEmail ?? actor.actor;
  const key = accountKey(account);
  const store = memory();
  if (!store.passes.get(key)?.running) {
    const discovery = await readAccountDiscovery(actor, deps, { refresh: options.refresh });
    const now = deps.now?.() ?? Date.now();
    const due = discovery.projects
      .filter(project => !project.missing)
      .filter(project => options.refresh || !project.access || !isProjectAccessFresh(project.access, now))
      .map(project => project.projectId);
    // Another request may have started a pass while the list loaded.
    if (!store.passes.get(key)?.running && due.length > 0) {
      const pass: Pass = {
        running: true, checked: 0, total: due.length, startedAt: new Date(now).toISOString(), finishedAt: null, error: null,
        promise: null,
      };
      store.passes.set(key, pass);
      pass.promise = runPass(pass, deps, account, due);
    }
  }
  return readAccountDiscovery(actor, deps);
}

class AccountSwitchedError extends Error {}

async function runPass(pass: Pass, deps: AccountDiscoveryDependencies, account: string, projectIds: string[]) {
  const saves: Promise<void>[] = [];
  try {
    await checkProjects(deps.accounts, projectIds, {
      concurrency: DISCOVERY_CONCURRENCY,
      onResult: access => {
        // gcloud switched to another account while the pass ran: its answers belong to that account.
        if (access.account && accountKey(access.account) !== accountKey(account)) throw new AccountSwitchedError();
        saves.push(upsertProjectAccess(deps.pool, { ...access, account: accountKey(account) })
          .then(() => { pass.checked++; }));
      },
    });
    await Promise.all(saves);
  } catch (error) {
    await Promise.allSettled(saves);
    pass.error = isSignInRequiredError(error) || error instanceof AccountSwitchedError
      ? 'Your Google sign-in changed while Soldeck was checking. Sign in again.'
      : 'Soldeck could not finish checking your projects. Try "Check my access again".';
  } finally {
    pass.running = false;
    pass.finishedAt = new Date(deps.now?.() ?? Date.now()).toISOString();
  }
}

/** Waits for the account's running pass (tests). */
export async function waitForDiscoveryCheck(account: string): Promise<void> {
  await memory().passes.get(accountKey(account))?.promise;
}

function wantsRefresh(request: Request) {
  return ['1', 'true'].includes(new URL(request.url).searchParams.get('refresh') ?? '');
}

/**
 * "Check my access again" also asks Google again which stored projects the account can reach
 * (project-scope.ts), so a project the account was just given shows up at once.
 */
async function withFreshReach<T extends ActorContext>(actor: T, refresh: boolean): Promise<T> {
  if (!refresh) return actor;
  const reach = await refreshProjectReach(actor);
  if (!reach) return actor;
  const { hiddenCloudTargetIds: _stale, ...rest } = actor;
  return (reach.hiddenCloudTargetIds.length ? { ...rest, hiddenCloudTargetIds: reach.hiddenCloudTargetIds } : rest) as T;
}

const DISCOVERY_FAILURE = 'Soldeck could not list your Google Cloud projects. Try again in a minute.';

const answer = (run: () => Promise<Response>) => respond(run, {
  failure: DISCOVERY_FAILURE,
  // Nearly always Google not answering: 503, logged with a request id like every unforeseen failure.
  failureStatus: 503,
  errors: error => {
    if (isSignInRequiredError(error)) {
      return jsonNoStore({ error: (error as Error).message, code: 'sign_in_required' }, { status: 401 });
    }
    return null;
  },
});

export function accountDiscoveryRoutes(load?: () => Promise<AccountDiscoveryDependencies>) {
  const dependencies = () => (load ?? overrideDependencies ?? defaultDependencies)();
  return {
    GET(request: Request) {
      return answer(async () => {
        const actor = await withFreshReach(await authorizeRequest(request), wantsRefresh(request));
        return jsonNoStore(await readAccountDiscovery(actor, await dependencies(), { refresh: wantsRefresh(request) }));
      });
    },
    POST(request: Request) {
      return answer(async () => {
        const actor = await withFreshReach(await authorizeRequest(request), wantsRefresh(request));
        return jsonNoStore(await startDiscoveryCheck(actor, await dependencies(), { refresh: wantsRefresh(request) }), { status: 202 });
      });
    },
  };
}
