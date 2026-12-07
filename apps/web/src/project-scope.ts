/**
 * The signed-in Google account sees only the projects it can reach (round 21).
 *
 * This is the one place the web app decides what is hidden. `authenticateRequest` (auth.ts) asks
 * it for every API request and every page:
 *
 * 1. `resolveHiddenProjects` answers the stored projects (Cloud Targets) the account cannot reach
 *    in Google Cloud right now (packages/db/src/project-reach.ts, remembered per account for 15
 *    minutes). The answer travels with the actor as `hiddenCloudTargetIds`, and the lists filter by it.
 * 2. `assertRequestVisible` looks at every id the request names (in its path, its query and its
 *    JSON body). When one of them belongs only to hidden projects, the request is answered
 *    `404 Not found.`, the same for every route, before the handler runs.
 *
 * Nothing stored is deleted: the project is there again when an account that can reach it signs in.
 */
import type { Pool } from 'pg';
import { NotVisibleToAccountError, type ActorContext } from '../../../packages/core/src/actor';
import {
  collectStrings, collectUuids, hiddenEntityIds, resolveProjectReach, type ProjectReach, type ProjectReachProbe,
} from '../../../packages/db/src/project-reach';

export interface ProjectScopeDependencies {
  pool: Pool;
  /** Asks Google, as the signed-in account, whether it shows a project. */
  probe: ProjectReachProbe;
}

let override: (() => Promise<ProjectScopeDependencies>) | null = null;

/**
 * Tests: where reach is read from. `null` restores the default. Under Vitest the default hides
 * nothing (route tests use made-up project ids no fake account lists), so tests of this rule
 * install their own.
 */
export function setProjectScopeDependencies(load: (() => Promise<ProjectScopeDependencies>) | null): void {
  override = load;
}

async function dependencies(): Promise<ProjectScopeDependencies | null> {
  if (override) return override();
  if (process.env.VITEST === 'true') return null;
  const { getRuntime, getProjectLifecyclePort } = await import('./runtime');
  return { pool: (await getRuntime()).pool, probe: getProjectLifecyclePort() };
}

/** The stored projects `account` cannot reach, or null when nothing is hidden. */
export async function resolveHiddenProjects(organizationId: string, account: string, nowMs?: number): Promise<ProjectReach | null> {
  const deps = await dependencies();
  if (!deps) return null;
  const reach = await resolveProjectReach(deps.pool, deps.probe, organizationId, account, { now: nowMs });
  return reach.hiddenCloudTargetIds.length ? reach : null;
}

/** Asks Google again about every stored project ("Check my access again", and after connecting a project). */
export async function refreshProjectReach(actor: ActorContext): Promise<ProjectReach | null> {
  const deps = await dependencies();
  if (!deps) return null;
  return resolveProjectReach(deps.pool, deps.probe, actor.organizationId, actor.googleEmail ?? actor.actor, { refresh: true });
}

async function bodyOf(request: Request): Promise<unknown> {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase()) || request.bodyUsed || !request.body) return null;
  if (!(request.headers.get('content-type') ?? '').toLowerCase().includes('json')) return null;
  try {
    return await request.clone().json();
  } catch {
    return null;
  }
}

/** Hidden things are asked about again at most this often when a request names one. */
const RECHECK_AFTER_MS = 60_000;
const lastRecheck = new Map<string, number>();

/** True when the request names something that belongs only to the hidden projects of `reach`. */
async function namesHidden(deps: ProjectScopeDependencies, organizationId: string, reach: ProjectReach,
  strings: ReadonlySet<string>, ids: ReadonlySet<string>): Promise<boolean> {
  const hiddenProjects = new Set(reach.hiddenProjectIds);
  for (const value of strings) if (hiddenProjects.has(value.trim())) return true;
  if (!ids.size) return false;
  return (await hiddenEntityIds(deps.pool, organizationId, [...ids], reach.hiddenCloudTargetIds)).length > 0;
}

/**
 * Throws `NotVisibleToAccountError` (HTTP 404 "Not found.") when the request names something that
 * belongs only to projects the account cannot reach: a Soldeck id anywhere in the path, the query
 * or the JSON body, or the GCP project id of a hidden project.
 *
 * Before it refuses, Google is asked once more (at most once a minute per account), so an account
 * that was just given access to a project does not wait 15 minutes for it. Answers the reach to
 * use for the rest of the request.
 */
export async function assertRequestVisible(request: Request, organizationId: string, reach: ProjectReach): Promise<ProjectReach> {
  const deps = await dependencies();
  if (!deps) return reach;
  const url = new URL(request.url);
  const body = await bodyOf(request);
  let path = url.pathname;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    // An undecodable path names nothing.
  }
  const query = [...url.searchParams.values()];
  const strings = collectStrings(body, new Set([...path.split('/'), ...query]));
  const ids = collectUuids(body, collectUuids([path, ...query]));
  if (!(await namesHidden(deps, organizationId, reach, strings, ids))) return reach;
  const now = Date.now();
  if (now - (lastRecheck.get(reach.account) ?? 0) >= RECHECK_AFTER_MS) {
    lastRecheck.set(reach.account, now);
    const again = await resolveProjectReach(deps.pool, deps.probe, organizationId, reach.account, { refresh: true });
    if (!(await namesHidden(deps, organizationId, again, strings, ids))) return again;
  }
  throw new NotVisibleToAccountError();
}

/** Tests: forget when Google was last asked again. */
export function resetProjectScopeRechecks(): void {
  lastRecheck.clear();
}

/** True when the Cloud Target is hidden from the actor. */
export function isHiddenTarget(actor: Pick<ActorContext, 'hiddenCloudTargetIds'>, cloudTargetId: string | null | undefined): boolean {
  return Boolean(cloudTargetId && actor.hiddenCloudTargetIds?.includes(cloudTargetId));
}

/** `items` without those in hidden projects. `targetOf` answers an item's Cloud Target id (null: not in a project). */
export function visibleTo<T>(
  actor: Pick<ActorContext, 'hiddenCloudTargetIds'>, items: readonly T[], targetOf: (item: T) => string | null | undefined,
): T[] {
  if (!actor.hiddenCloudTargetIds?.length) return [...items];
  return items.filter(item => !isHiddenTarget(actor, targetOf(item)));
}
