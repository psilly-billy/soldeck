import { BucketError } from '../../../packages/core/src/buckets';
import { DatabaseDeleteRequestError } from '../../../packages/core/src/database-deletion';
import type { ActorContext } from '../../../packages/core/src/actor';
import { FakeSecretValueAdapter, type ManagedExtraType, type SecretValuePort } from '../../../packages/core/src/managed-extras';
import { EditConfirmationRequiredError } from '../../../packages/core/src/managed-edits';
import {
  ConfirmationRequiredError, EnvironmentLockedError, InvalidConfirmationError, InvalidManagedResource, ManagedResourceNotFound,
} from '../../../packages/core/src/managed-resources';
import { managedExtras } from '../../../packages/db/src/managed-extras';
import { GcpDay2OperationsAdapter } from '../../worker/src/gcp-ops-adapter';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { splitConfirmOverrides } from '../../../packages/core/src/overrides';
import { getRuntime } from './runtime';

const secretValues: SecretValuePort = process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
  ? new FakeSecretValueAdapter()
  : new GcpDay2OperationsAdapter();

export async function getManagedExtras(actor: ActorContext) {
  const { pool, boss } = await getRuntime();
  return managedExtras(pool, boss, actor, secretValues);
}

type GetExtras = (actor: ActorContext) => Promise<ReturnType<typeof managedExtras>>;

async function respond(run: () => Promise<unknown>, status = 200) {
  try {
    return jsonNoStore(await run(), { status });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof BucketError) return jsonNoStore({ error: error.message, code: error.code }, { status: error.status });
    if (error instanceof DatabaseDeleteRequestError) return jsonNoStore({ error: error.message, code: error.code }, { status: error.status });
    if (error instanceof SyntaxError) return jsonNoStore({ error: 'Invalid JSON body.' }, { status: 400 });
    if (error instanceof InvalidManagedResource) return jsonNoStore({ error: error.message }, { status: 400 });
    if (error instanceof ManagedResourceNotFound) return jsonNoStore({ error: error.message }, { status: 404 });
    if (error instanceof EnvironmentLockedError) return jsonNoStore({ error: error.message }, { status: 409 });
    return jsonNoStore({ error: 'Managed Resource request failed. Try again.' }, { status: 500 });
  }
}

const upsertMethods = {
  database: 'upsertDatabase', secret: 'upsertSecret', bucket: 'upsertBucket', job: 'upsertJob',
} as const;

type Context = { params: Promise<{ id: string }> };

export function managedExtrasRoute(type: ManagedExtraType, get: GetExtras = getManagedExtras) {
  return {
    async GET(request: Request, { params }: Context) {
      const { id } = await params;
      return respond(async () => {
        const actor = await authorizeRequest(request);
        return (await get(actor)).listForEnvironment(id, type);
      });
    },

    async POST(request: Request, { params }: Context) {
      try {
        const actor = await authorizeRequest(request);
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return jsonNoStore({ error: 'Send an application/json request body.' }, { status: 415 });
        }
        const { id } = await params;
        const { body, confirmed } = splitConfirmOverrides<unknown>(await request.json());
        return jsonNoStore(await (await get(actor))[upsertMethods[type]](id, body, confirmed), { status: 202 });
      } catch (error) {
        const authResponse = authErrorResponse(error);
        if (authResponse) return authResponse;
        if (error instanceof SyntaxError) return jsonNoStore({ error: 'Invalid JSON body.' }, { status: 400 });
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
        return jsonNoStore({ error: 'Managed Resource request failed. Try again.' }, { status: 500 });
      }
    },

    async DELETE(request: Request, { params }: Context) {
      const { id } = await params;
      const resourceId = new URL(request.url).searchParams.get('resourceId') ?? '';
      return respond(async () => {
        const actor = await authorizeRequest(request);
        const extras = await get(actor);
        const raw: unknown = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json'
          ? await request.json().catch(() => undefined) : undefined;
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
