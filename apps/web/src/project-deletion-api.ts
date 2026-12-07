/**
 * "Delete project" and "Restore project" (round 21): a Google Cloud project deleted, and restored,
 * as the signed-in Google account.
 *
 * - `GET /api/cloud-targets/{id}/deletion` answers what the dialog shows: what still blocks the
 *   deletion (things Soldeck manages, work that is running or queued) and what else is in the
 *   project that Soldeck did not create (counts by kind, from the latest sync). Read-only.
 * - `POST /api/cloud-targets/{id}/deletion` with `{ "confirmProjectId": "<the project ID>" }`
 *   deletes the project (Resource Manager v3 `projects.delete`). It is refused with HTTP 409
 *   `project_not_empty` while Soldeck manages anything in the project: that is a data-integrity
 *   rule, not a warning, so no `confirmOverrides` lifts it.
 * - `GET /api/deleted-projects` lists the deleted projects with what Google says about each now.
 * - `POST /api/cloud-targets/{id}/deletion/restore` restores one (`projects.undelete`) and
 *   connects it again.
 * - `POST /api/cloud-targets/{id}/deletion/dismiss` removes one that cannot be restored any more
 *   from the list. Its Activity history stays.
 *
 * Google decides who may delete or restore: a refusal is answered with Google's reason.
 */
import type { ActorContext } from '../../../packages/core/src/actor';
import { CloudTargetConflict, CloudTargetNotFound } from '../../../packages/core/src/index';
import { GCP_PERMISSION_DENIED_CODE } from '../../../packages/core/src/gcp-permissions';
import { missingPermissionReason } from '../../../packages/core/src/project-creation';
import {
  InvalidProjectDeletion, isProjectLifecycleRefused, isProjectNotEmptyError, parseProjectDeletionRequest,
  PROJECT_DELETION_REFUSED_CODE, PROJECT_NOT_EMPTY_CODE, PROJECT_RESTORE_REFUSED_CODE, PROJECT_UNDELETE_PERMISSION,
  type DeletedProject, type GoogleProjectLifecycle, type ProjectLifecyclePort,
} from '../../../packages/core/src/project-deletion';
import type { DeletedProjectRecord, projectDeletions } from '../../../packages/db/src/project-deletion';
import { isSignInRequiredError } from '../../worker/src/gcp-user-credentials';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { JsonBodyTooLarge, readJsonBody } from './json-body';

type ProjectDeletions = ReturnType<typeof projectDeletions>;

export interface ProjectDeletionApiDependencies {
  deletions: (actor: ActorContext) => Promise<ProjectDeletions>;
  lifecycle: ProjectLifecyclePort;
}

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const UNKNOWN: GoogleProjectLifecycle = { state: 'UNKNOWN', deleteTime: null };

async function defaultDependencies(): Promise<ProjectDeletionApiDependencies> {
  // A test must say what Google answers: the default would reach the real Google Cloud.
  if (process.env.VITEST === 'true') throw new Error('Tests of project deletion must inject their dependencies.');
  const { getProjectDeletionsRuntime, getProjectLifecyclePort } = await import('./runtime');
  return { deletions: getProjectDeletionsRuntime, lifecycle: getProjectLifecyclePort() };
}

/** One deleted project as the page shows it: what Soldeck recorded plus what Google says now. */
async function describe(record: DeletedProjectRecord, deletions: ProjectDeletions, lifecycle: ProjectLifecyclePort): Promise<DeletedProject> {
  const google = await lifecycle.readProject(record.projectId).catch(() => UNKNOWN);
  const status = deletions.statusOf(record, google.state);
  if (google.state === 'NOT_VISIBLE' && !record.purgedAt) await deletions.notePurged(record.id).catch(() => undefined);
  let restoreDisabledReason: string | null = null;
  if (status === 'restorable' && google.state === 'DELETE_REQUESTED') {
    // Disabled only when Google says the account may not restore it. A check that failed leaves it enabled.
    const allowed = await lifecycle.canRestore(record.projectId).catch(() => null);
    if (allowed === false) restoreDisabledReason = missingPermissionReason(PROJECT_UNDELETE_PERMISSION, record.displayName || record.projectId);
  }
  return {
    id: record.id, projectId: record.projectId, displayName: record.displayName, status,
    deletedAt: google.state === 'DELETE_REQUESTED' && google.deleteTime && !Number.isNaN(Date.parse(google.deleteTime))
      ? new Date(google.deleteTime).toISOString() : record.deletedAt,
    deletedFrom: record.deletedFrom, deletedBy: record.deletedBy, restorableUntil: record.restorableUntil,
    restoreDisabledReason,
    note: google.state === 'UNKNOWN' ? 'Soldeck could not ask Google Cloud about this project just now.' : null,
  };
}

function refusalResponse(error: unknown, code: string): Response | null {
  if (!isProjectLifecycleRefused(error)) return null;
  return jsonNoStore({
    error: error.message,
    // The browser shows a `gcp_permission_denied` message exactly as sent (apps/web/src/lib/api.ts).
    code: error.kind === 'permission' ? GCP_PERMISSION_DENIED_CODE : code,
    kind: error.kind,
  }, { status: error.status });
}

async function respond(run: () => Promise<Response>, refusedCode: string, failure: string) {
  try {
    return await run();
  } catch (error) {
    const mapped = authErrorResponse(error);
    if (mapped) return mapped;
    if (isSignInRequiredError(error)) {
      return jsonNoStore({ error: (error as Error).message, code: 'sign_in_required' }, { status: 401 });
    }
    if (isProjectNotEmptyError(error)) {
      return jsonNoStore({ error: error.message, code: PROJECT_NOT_EMPTY_CODE, blockers: error.blockers }, { status: 409 });
    }
    const refused = refusalResponse(error, refusedCode);
    if (refused) return refused;
    if (error instanceof InvalidProjectDeletion) return jsonNoStore({ error: error.message }, { status: 400 });
    if (error instanceof JsonBodyTooLarge) return jsonNoStore({ error: error.message }, { status: 413 });
    if (error instanceof SyntaxError) return jsonNoStore({ error: 'Invalid JSON body.' }, { status: 400 });
    if (error instanceof CloudTargetNotFound) return jsonNoStore({ error: error.message }, { status: 404 });
    if (error instanceof CloudTargetConflict) return jsonNoStore({ error: error.message }, { status: 409 });
    return jsonNoStore({ error: failure }, { status: 500 });
  }
}

function requireId(id: string): string {
  if (!UUID.test(id)) throw new CloudTargetNotFound('Project not found.');
  return id;
}

async function requireNoBody(request: Request) {
  if ((await request.text()).trim().length > 0) throw new InvalidProjectDeletion('This action does not accept a request body.');
}

export function projectDeletionRoutes(load?: () => Promise<ProjectDeletionApiDependencies>) {
  const dependencies = () => (load ?? defaultDependencies)();
  return {
    /** `GET /api/cloud-targets/{id}/deletion` */
    PREVIEW(request: Request, id: string) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        const deps = await dependencies();
        return jsonNoStore(await (await deps.deletions(actor)).preview(requireId(id)));
      }, PROJECT_DELETION_REFUSED_CODE, 'Soldeck could not read what is in this project. Try again.');
    },
    /** `POST /api/cloud-targets/{id}/deletion` */
    DELETE_PROJECT(request: Request, id: string) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        requireId(id);
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return jsonNoStore({ error: 'Send the project ID to confirm as JSON.' }, { status: 415 });
        }
        const { confirmProjectId } = parseProjectDeletionRequest(await readJsonBody(request));
        const deps = await dependencies();
        const deletions = await deps.deletions(actor);
        const record = await deletions.deleteFromGoogle(id, confirmProjectId);
        return jsonNoStore({ deleted: await describe(record, deletions, deps.lifecycle) });
      }, PROJECT_DELETION_REFUSED_CODE,
      'Soldeck could not finish deleting the project. Look at the project in Google Cloud before you try again.');
    },
    /** `GET /api/deleted-projects` */
    LIST(request: Request) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        const deps = await dependencies();
        const deletions = await deps.deletions(actor);
        const projects: DeletedProject[] = [];
        // One after the other: there are few of them, and Google is asked twice for each.
        for (const record of await deletions.listDeleted()) projects.push(await describe(record, deletions, deps.lifecycle));
        return jsonNoStore({ projects });
      }, PROJECT_DELETION_REFUSED_CODE, 'Soldeck could not list the deleted projects. Try again.');
    },
    /** `POST /api/cloud-targets/{id}/deletion/restore` */
    RESTORE(request: Request, id: string) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        requireId(id);
        await requireNoBody(request);
        const deps = await dependencies();
        return jsonNoStore({ project: await (await deps.deletions(actor)).restoreFromGoogle(id) });
      }, PROJECT_RESTORE_REFUSED_CODE,
      'Soldeck could not finish restoring the project. Look at the project in Google Cloud before you try again.');
    },
    /** `POST /api/cloud-targets/{id}/deletion/dismiss` */
    DISMISS(request: Request, id: string) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        requireId(id);
        await requireNoBody(request);
        const deps = await dependencies();
        const deletions = await deps.deletions(actor);
        const record = await deletions.findDeleted(id);
        if (!record) throw new CloudTargetNotFound('Project not found.');
        const google = await deps.lifecycle.readProject(record.projectId).catch(() => UNKNOWN);
        await deletions.removeFromList(id, google.state);
        return new Response(null, { status: 204 });
      }, PROJECT_DELETION_REFUSED_CODE, 'Soldeck could not remove the project from the list. Try again.');
    },
  };
}
