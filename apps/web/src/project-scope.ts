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
 *    body, read as JSON, as a form and as text). When one of them belongs only to hidden projects,
 *    the request is answered `404 Not found.`, the same for every route.
 *
 * Nothing stored is deleted: the project is there again when an account that can reach it signs in.
 */
import type { Pool } from 'pg';
import { NotVisibleToAccountError, type ActorContext } from '../../../packages/core/src/actor';
import {
  collectStrings, collectUuids, hiddenEntityIds, resolveProjectReach, type ProjectReach, type ProjectReachProbe,
} from '../../../packages/db/src/project-reach';
import { currentRequestContext, MAX_BODY_LIMIT_BYTES, readStreamWithLimit, RequestBodyTooLarge } from './json-body';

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

/** What a request names: its strings (to look for a hidden project's own id) and the Soldeck ids in them. */
interface RequestNames {
  strings: Set<string>;
  ids: Set<string>;
}

/**
 * The bytes of the request body, or null when the request has none.
 *
 * Inside `apiRoute` they are the bytes the wrapper read and kept for this request, so the guard
 * sees the body whatever its content type and whether or not the handler has read it. Outside it
 * (a unit test calling a module function, a route not yet wrapped) the request is cloned and read,
 * up to the largest body any route may accept. A body that is there but cannot be read is refused,
 * never skipped.
 */
async function bodyBytes(request: Request): Promise<Uint8Array | null> {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase())) return null;
  const kept = currentRequestContext();
  if (kept) return kept.body.byteLength ? kept.body : null;
  if (!request.body) return null;
  if (request.bodyUsed) {
    throw new Error('The request body was read before the account check. Export the route with apiRoute, or check the account first.');
  }
  if (Number(request.headers.get('content-length')) > MAX_BODY_LIMIT_BYTES) throw new RequestBodyTooLarge(MAX_BODY_LIMIT_BYTES);
  return readStreamWithLimit(request.clone().body, MAX_BODY_LIMIT_BYTES);
}

/**
 * Adds everything a body names, read in every way a handler could read it: as JSON (whatever the
 * `Content-Type` says), as URL-encoded form fields, as multipart form fields (names, values, file
 * names and file contents), and as plain text.
 */
async function collectFromBody(bytes: Uint8Array, contentType: string | null, names: RequestNames): Promise<void> {
  const add = (value: unknown) => {
    collectStrings(value, names.strings);
    collectUuids(value, names.ids);
  };
  const text = new TextDecoder().decode(bytes);
  add(text);
  try {
    const parsed: unknown = JSON.parse(text);
    add(parsed);
    // Object keys can be ids too.
    collectUuids(parsed, names.ids);
  } catch {
    // Not JSON.
  }
  for (const [key, value] of new URLSearchParams(text)) add([key, value]);
  if ((contentType ?? '').toLowerCase().includes('multipart/form-data')) {
    try {
      const form = await new Response(bytes as Uint8Array<ArrayBuffer>, { headers: { 'Content-Type': contentType! } }).formData();
      for (const [key, value] of form) {
        add(key);
        add(typeof value === 'string' ? value : [value.name, await value.text()]);
      }
    } catch {
      // Not a form a handler could read either; the text above was still looked at.
    }
  }
}

/** Everything the request names in its path, its query and its body. */
async function namesOf(request: Request): Promise<RequestNames> {
  const url = new URL(request.url);
  let path = url.pathname;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    // An undecodable path names nothing.
  }
  const query = [...url.searchParams.entries()].flat();
  const names: RequestNames = { strings: new Set([...path.split('/'), ...query]), ids: collectUuids([path, ...query]) };
  const bytes = await bodyBytes(request);
  if (bytes) await collectFromBody(bytes, request.headers.get('content-type'), names);
  return names;
}

/**
 * True when `text` holds `projectId` as a whole word: `prod` is in `projects/prod/secrets/x` and in
 * `{"projectId":"prod"}`, not in `production` or `example-prod`.
 */
export function mentionsProjectId(text: string, projectId: string): boolean {
  const id = projectId.trim().toLowerCase();
  if (!id) return false;
  const lower = text.toLowerCase();
  const isWordCharacter = (character: string | undefined) => character !== undefined && /[a-z0-9_-]/.test(character);
  for (let at = lower.indexOf(id); at !== -1; at = lower.indexOf(id, at + 1)) {
    if (!isWordCharacter(lower[at - 1]) && !isWordCharacter(lower[at + id.length])) return true;
  }
  return false;
}

/** Hidden things are asked about again at most this often when a request names one. */
const RECHECK_AFTER_MS = 60_000;
const lastRecheck = new Map<string, number>();

/** True when the request names something that belongs only to the hidden projects of `reach`. */
async function namesHidden(deps: ProjectScopeDependencies, organizationId: string, reach: ProjectReach,
  names: RequestNames): Promise<boolean> {
  for (const projectId of reach.hiddenProjectIds) {
    for (const value of names.strings) if (mentionsProjectId(value, projectId)) return true;
  }
  if (!names.ids.size) return false;
  return (await hiddenEntityIds(deps.pool, organizationId, [...names.ids], reach.hiddenCloudTargetIds)).length > 0;
}

/**
 * Throws `NotVisibleToAccountError` (HTTP 404 "Not found.") when the request names something that
 * belongs only to projects the account cannot reach: a Soldeck id anywhere in the path, the query
 * or the body, or the GCP project id of a hidden project. No body type and no reading order skips
 * the body: see `bodyBytes` and `collectFromBody`.
 *
 * Before it refuses, Google is asked once more (at most once a minute per account), so an account
 * that was just given access to a project does not wait 15 minutes for it. Answers the reach to
 * use for the rest of the request.
 */
export async function assertRequestVisible(request: Request, organizationId: string, reach: ProjectReach): Promise<ProjectReach> {
  const deps = await dependencies();
  if (!deps) return reach;
  const names = await namesOf(request);
  if (!(await namesHidden(deps, organizationId, reach, names))) return reach;
  const now = Date.now();
  if (now - (lastRecheck.get(reach.account) ?? 0) >= RECHECK_AFTER_MS) {
    lastRecheck.set(reach.account, now);
    const again = await resolveProjectReach(deps.pool, deps.probe, organizationId, reach.account, { refresh: true });
    if (!(await namesHidden(deps, organizationId, again, names))) return again;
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
