import { RetainedBackupError } from '../../../packages/core/src/database-deletion';
import type { ActorContext } from '../../../packages/core/src/actor';
import type { retainedDatabaseBackups } from '../../../packages/db/src/retained-backups';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { JsonBodyTooLarge, readJsonBody } from './json-body';
import { getRetainedBackupsRuntime } from './runtime';
import { gcpRefusalResponse } from './gcp-refusal-response';
import { GCP_PERMISSION_DENIED_CODE } from '../../../packages/core/src/gcp-permissions';

type Service = ReturnType<typeof retainedDatabaseBackups>;
export type GetRetainedBackups = (actor: ActorContext) => Promise<Service>;

async function respond(run: () => Promise<Response>) {
  try {
    return await run();
  } catch (error) {
    const auth = authErrorResponse(error);
    if (auth) return auth;
    if (error instanceof RetainedBackupError) {
      // Google refused: `gcp_permission_denied`, with Google's reason as the message.
      const code = error.code === 'permission_denied' ? GCP_PERMISSION_DENIED_CODE : error.code;
      return jsonNoStore({ error: error.message, code }, { status: error.status });
    }
    const refused = gcpRefusalResponse(error);
    if (refused) return refused;
    if (error instanceof SyntaxError) return jsonNoStore({ error: 'Invalid JSON body.' }, { status: 400 });
    if (error instanceof JsonBodyTooLarge) return jsonNoStore({ error: error.message }, { status: 413 });
    return jsonNoStore({ error: 'Soldeck could not reach Google Cloud to read Cloud SQL backups. Check that you are signed in with Google, then try again.' }, { status: 502 });
  }
}

/** GET: backups of deleted databases in one project (read access). */
export function listDeletedDatabaseBackups(cloudTargetId: string, request: Request, get: GetRetainedBackups = getRetainedBackupsRuntime) {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    return jsonNoStore(await (await get(actor)).list(cloudTargetId));
  });
}

/** DELETE: one backup of a deleted database, body `{ instanceNameConfirmation }`. */
export function deleteDeletedDatabaseBackup(cloudTargetId: string, backupId: string, request: Request,
  get: GetRetainedBackups = getRetainedBackupsRuntime) {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return jsonNoStore({ error: 'Send an application/json request body.' }, { status: 415 });
    }
    const body = await readJsonBody(request);
    return jsonNoStore(await (await get(actor)).delete(cloudTargetId, backupId, body), { status: 202 });
  });
}
