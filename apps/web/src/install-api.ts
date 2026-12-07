/**
 * GET  /api/install              this install's id, its history, environments in conflict, take-over
 *                                candidates and whether the user should be asked.
 * POST /api/install/take-over    "This install replaces the original" (database only, no GCP calls).
 *                                `{ all: true, expectedInstallIds }` is the one-click answer; while another install
 *                                was seen recently it answers 409 `confirmation_required` (warning `copied_database`)
 *                                and proceeds with `confirmOverrides: ["copied_database"]`.
 *                                `{ previousInstallId }` is the typed confirmation.
 * POST /api/install/copy-answer  `{ answer: 'copy' | 'ask_again' }`: "No, this is a copy".
 */
import type { ActorContext } from '../../../packages/core/src/actor';
import {
  answerInstallCopy, installIdentitySummary, InstallTakeOverError, takeOverInstall,
} from '../../../packages/db/src/install-identity';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { getRuntime } from './runtime';

export interface InstallService {
  summary(): ReturnType<typeof installIdentitySummary>;
  takeOver(request: unknown): ReturnType<typeof takeOverInstall>;
  answerCopy(input: unknown): ReturnType<typeof answerInstallCopy>;
}

export type GetInstallService = (actor: ActorContext) => Promise<InstallService>;

export async function getInstallService(actor: ActorContext): Promise<InstallService> {
  const { pool } = await getRuntime();
  return {
    summary: () => installIdentitySummary(pool, actor.organizationId, actor.hiddenCloudTargetIds),
    takeOver: request => takeOverInstall(pool, actor, request),
    answerCopy: input => answerInstallCopy(pool, actor, input),
  };
}

async function respond(run: () => Promise<unknown>) {
  try {
    return jsonNoStore(await run());
  } catch (error) {
    const auth = authErrorResponse(error);
    if (auth) return auth;
    if (error instanceof InstallTakeOverError) {
      return jsonNoStore({ error: error.message, code: error.code }, { status: error.status });
    }
    return jsonNoStore({ error: 'Install request failed. Try again.', code: 'internal_error' }, { status: 500 });
  }
}

async function jsonBody(request: Request): Promise<Record<string, unknown> | null> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new InstallTakeOverError('Send an application/json request body.', 415);
  }
  try {
    const body = await request.json() as unknown;
    return body && typeof body === 'object' ? body as Record<string, unknown> : null;
  } catch {
    throw new InstallTakeOverError('Invalid JSON body.', 400);
  }
}

export function installRoute(get: GetInstallService = getInstallService) {
  return {
    detail(request: Request) {
      return respond(async () => (await get(await authorizeRequest(request))).summary());
    },
    takeOver(request: Request) {
      return respond(async () => {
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
      return respond(async () => {
        const actor = await authorizeRequest(request);
        return (await get(actor)).answerCopy(await jsonBody(request));
      });
    },
  };
}
