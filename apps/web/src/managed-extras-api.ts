import { BucketError } from '../../../packages/core/src/buckets';
import { DatabaseDeleteRequestError } from '../../../packages/core/src/database-deletion';
import type { ActorContext } from '../../../packages/core/src/actor';
import { type ManagedExtraType, type SecretValuePort } from '../../../packages/core/src/managed-extras';
import { FakeSecretValueAdapter } from '../../../packages/core/src/fakes/managed-extras';
import { EditConfirmationRequiredError } from '../../../packages/core/src/managed-edits';
import {
  ConfirmationRequiredError, EnvironmentLockedError, InvalidConfirmationError, InvalidManagedResource, ManagedResourceNotFound,
} from '../../../packages/core/src/managed-resources';
import { managedExtras } from '../../../packages/db/src/managed-extras';
import { GcpDay2OperationsAdapter } from '@soldeck/gcp/gcp-day2-operations-adapter';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { googleErrorResponse } from './gcp-refusal-response';
import { requestJson } from './json-body';
import { splitConfirmOverrides } from '../../../packages/core/src/overrides';
import { getBucketsPort, getRuntime } from './runtime';

const secretValues: SecretValuePort = process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
  ? new FakeSecretValueAdapter()
  : new GcpDay2OperationsAdapter();

export async function getManagedExtras(actor: ActorContext) {
  const { pool, boss } = await getRuntime();
  return managedExtras(pool, boss, actor, secretValues, getBucketsPort());
}

type GetExtras = (actor: ActorContext) => Promise<ReturnType<typeof managedExtras>>;

function managedExtrasErrors(error: unknown): Response | null {
  if (error instanceof BucketError) return jsonNoStore({ error: error.message, code: error.code }, { status: error.status });
  if (error instanceof DatabaseDeleteRequestError) return jsonNoStore({ error: error.message, code: error.code }, { status: error.status });
  // A risky Job or Bucket edit sent without its confirmations: the missing risk ids let the form ask for them.
  if (error instanceof EditConfirmationRequiredError) {
    return jsonNoStore({ error: error.message, code: 'confirmation_required', risks: error.risks }, { status: 400 });
  }
  if (error instanceof InvalidManagedResource || error instanceof ConfirmationRequiredError ||
      error instanceof InvalidConfirmationError) {
    return jsonNoStore({ error: error.message }, { status: 400 });
  }
  if (error instanceof ManagedResourceNotFound) return jsonNoStore({ error: error.message }, { status: 404 });
  if (error instanceof EnvironmentLockedError) return jsonNoStore({ error: error.message }, { status: 409 });
  // Google refused writing a Secret value: its reason, as Google gave it.
  return googleErrorResponse(error);
}

const answer = (run: () => Promise<unknown>, status = 200) => respond(run, {
  failure: 'Managed Resource request failed. Try again.',
  errors: managedExtrasErrors,
  status,
});

const upsertMethods = {
  database: 'upsertDatabase', secret: 'upsertSecret', bucket: 'upsertBucket', job: 'upsertJob', topic: 'upsertTopic', alert: 'upsertAlert',
} as const;

type Context = { params: Promise<{ id: string }> };

export function managedExtrasRoute(type: ManagedExtraType, get: GetExtras = getManagedExtras) {
  return {
    async GET(request: Request, { params }: Context) {
      const { id } = await params;
      return answer(async () => {
        const actor = await authorizeRequest(request);
        return (await get(actor)).listForEnvironment(id, type);
      });
    },

    POST(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return jsonNoStore({ error: 'Send an application/json request body.' }, { status: 415 });
        }
        const { id } = await params;
        const { body, confirmed } = splitConfirmOverrides<unknown>(await requestJson(request));
        return (await get(actor))[upsertMethods[type]](id, body, confirmed);
      }, 202);
    },

    async DELETE(request: Request, { params }: Context) {
      const { id } = await params;
      const resourceId = new URL(request.url).searchParams.get('resourceId') ?? '';
      return answer(async () => {
        const actor = await authorizeRequest(request);
        const extras = await get(actor);
        const raw: unknown = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json'
          ? await requestJson(request).catch(() => undefined) : undefined;
        // A bodyless delete is re-sent with `{ confirmOverrides }` once the user accepts its warnings.
        const { body: confirmation, confirmed } = splitConfirmOverrides(raw);
        if (type !== 'bucket' && type !== 'database') {
          return extras.removeManagedResource(id, resourceId, type, undefined, confirmed);
        }
        return extras.removeManagedResource(id, resourceId, type, confirmation, confirmed);
      }, 202);
    },
  };
}
