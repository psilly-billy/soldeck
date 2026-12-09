/**
 * What the signed-in Google account may do in a project (round 17): the replacement for Soldeck
 * roles. `getProjectAccess` is the server API; `projectAccessRoute` serves
 * `GET /api/cloud-targets/{id}/access` (`?refresh=1` asks Google again).
 */
import type { Pool } from 'pg';
import type { ActorContext } from '../../../packages/core/src/actor';
import type { AccountAccessPort, GcpProjectAccess } from '../../../packages/core/src/gcp-permissions';
import { findAccessProject, resolveProjectAccess, type AccessProject } from '../../../packages/db/src/account-access';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { getAccountAccessPort } from './google-session';

export interface ProjectAccessAnswer {
  project: AccessProject;
  access: GcpProjectAccess;
}

export class ProjectAccessNotFound extends Error {
  readonly status = 404;

  constructor() {
    super('Project not found.');
    this.name = 'ProjectAccessNotFound';
  }
}

export interface ProjectAccessDependencies {
  pool: Pool;
  accounts: AccountAccessPort;
}

async function defaultDependencies(): Promise<ProjectAccessDependencies> {
  const { getRuntime } = await import('./runtime');
  const [{ pool }, accounts] = await Promise.all([getRuntime(), getAccountAccessPort()]);
  return { pool, accounts };
}

/**
 * The actor's access in a project, by Cloud Target id or GCP project id. Cached for 15 minutes
 * (`refresh` asks Google now). Never throws for "denied"; throws `ProjectAccessNotFound` when the id
 * names no project of the actor's Organization (and is not a project id).
 */
export async function getProjectAccess(
  actor: ActorContext,
  cloudTargetIdOrProjectId: string,
  options: { refresh?: boolean; dependencies?: ProjectAccessDependencies } = {},
): Promise<ProjectAccessAnswer> {
  const { pool, accounts } = options.dependencies ?? await defaultDependencies();
  // A project the account cannot reach is answered like one Soldeck does not know (docs/adr/0006).
  const project = await findAccessProject(pool, actor, cloudTargetIdOrProjectId);
  if (!project) throw new ProjectAccessNotFound();
  const account = actor.googleEmail ?? actor.actor;
  const access = await resolveProjectAccess(pool, accounts, account, project.projectId, { refresh: options.refresh });
  return { project, access };
}

type Context = { params: Promise<{ id: string }> };

export function projectAccessRoute(dependencies?: () => Promise<ProjectAccessDependencies>) {
  return {
    GET(request: Request, { params }: Context) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        const refresh = ['1', 'true'].includes(new URL(request.url).searchParams.get('refresh') ?? '');
        return getProjectAccess(actor, (await params).id, {
          refresh, dependencies: dependencies ? await dependencies() : undefined,
        });
      }, {
        failure: 'Soldeck could not check what your Google account can do in this project. Try again.',
        errors: error => error instanceof ProjectAccessNotFound
          ? jsonNoStore({ error: error.message }, { status: 404 }) : null,
      });
    },
  };
}
