/**
 * GET  /api/install              this install's id, its history, environments in conflict, take-over
 *                                candidates and whether the user should be asked.
 * POST /api/install/take-over    "This install replaces the original" (database only, no GCP calls).
 *                                `{ all: true, expectedInstallIds }` is the one-click answer; while another install
 *                                was seen recently it answers 409 `confirmation_required` (warning `copied_database`)
 *                                and proceeds with `confirmOverrides: ["copied_database"]`.
 *                                `{ previousInstallId }` is the typed confirmation.
 * POST /api/install/copy-answer  `{ answer: 'copy' | 'ask_again' }`: "No, this is a copy".
 * POST /api/install/take-over-notice  `{ event }`: the signed-in account closes its notice that another
 *                                account took over an install id covering its projects. Kept per account
 *                                on the server and recorded in Activity.
 * POST /api/install/records-copy/replace  `{ environmentId, bucketGeneration, confirmation }`: the answer to
 *                                "the records copy in the bucket is newer than this database": this
 *                                database's records replace it (the environment's name typed to confirm).
 * POST /api/install/records-copy/other-stopped  the answer to "another running copy of this install":
 *                                every other database running under this install id is stopped for good.
 */
import type { ActorContext } from '../../../packages/core/src/actor';
import {
  answerInstallCopy, closeTakeOverNotice, installIdentitySummary, InstallTakeOverError, takeOverInstall,
} from '../../../packages/db/src/install-identity';
import { answerOtherCopyStopped, replaceRecordsCopyWithDatabase } from '../../../packages/db/src/records-copy-answers';
import { respond } from './api-route';
import { requestJson } from './json-body';
import { authorizeRequest, jsonNoStore } from './auth';
import { getRuntime } from './runtime';

export interface InstallService {
  summary(): ReturnType<typeof installIdentitySummary>;
  takeOver(request: unknown): ReturnType<typeof takeOverInstall>;
  answerCopy(input: unknown): ReturnType<typeof answerInstallCopy>;
  replaceRecordsCopy(environmentId: string, input: unknown): ReturnType<typeof replaceRecordsCopyWithDatabase>;
  otherCopyStopped(): ReturnType<typeof answerOtherCopyStopped>;
}

export type GetInstallService = (actor: ActorContext) => Promise<InstallService>;

export async function getInstallService(actor: ActorContext): Promise<InstallService> {
  const { pool } = await getRuntime();
  return {
    summary: () => installIdentitySummary(pool, actor.organizationId, actor.hiddenCloudTargetIds, actor.actor),
    takeOver: request => takeOverInstall(pool, actor, request),
    answerCopy: input => answerInstallCopy(pool, actor, input),
    replaceRecordsCopy: (environmentId, input) => replaceRecordsCopyWithDatabase(pool, actor, environmentId, input),
    otherCopyStopped: () => answerOtherCopyStopped(pool, actor),
  };
}

/** Closes the signed-in account's take-over notice. */
export type CloseTakeOverNotice = (actor: ActorContext, input: unknown) => ReturnType<typeof closeTakeOverNotice>;

async function closeNoticeInRuntime(actor: ActorContext, input: unknown) {
  return closeTakeOverNotice((await getRuntime()).pool, actor, input);
}

const answer = (run: () => Promise<unknown>) => respond(run, {
  failure: 'Install request failed. Try again.', code: 'internal_error',
  errors: error => error instanceof InstallTakeOverError
    ? jsonNoStore({ error: error.message, code: error.code }, { status: error.status }) : null,
});

async function jsonBody(request: Request): Promise<Record<string, unknown> | null> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new InstallTakeOverError('Send an application/json request body.', 415);
  }
  try {
    const body = await requestJson(request);
    return body && typeof body === 'object' ? body as Record<string, unknown> : null;
  } catch {
    throw new InstallTakeOverError('Invalid JSON body.', 400);
  }
}

export function installRoute(get: GetInstallService = getInstallService, closeNotice: CloseTakeOverNotice = closeNoticeInRuntime) {
  return {
    detail(request: Request) {
      return answer(async () => (await get(await authorizeRequest(request))).summary());
    },
    takeOver(request: Request) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        const body = await jsonBody(request);
        const takeOver = {
          ...(body?.all === true
            ? { all: true as const, expectedInstallIds: Array.isArray(body.expectedInstallIds) ? body.expectedInstallIds : undefined }
            : { previousInstallId: typeof body?.previousInstallId === 'string' ? body.previousInstallId : '' }),
          ...(body && 'confirmOverrides' in body ? { confirmOverrides: body.confirmOverrides } : {}),
        };
        return (await get(actor)).takeOver(takeOver);
      });
    },
    copyAnswer(request: Request) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        return (await get(actor)).answerCopy(await jsonBody(request));
      });
    },
    replaceRecordsCopy(request: Request) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        const body = await jsonBody(request);
        return (await get(actor)).replaceRecordsCopy(typeof body?.environmentId === 'string' ? body.environmentId : '', body);
      });
    },
    otherCopyStopped(request: Request) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        await jsonBody(request);
        return (await get(actor)).otherCopyStopped();
      });
    },
    closeNotice(request: Request) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        return closeNotice(actor, await jsonBody(request));
      });
    },
  };
}
