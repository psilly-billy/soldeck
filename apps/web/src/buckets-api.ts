import type { ActorContext } from '../../../packages/core/src/actor';
import { BucketError } from '../../../packages/core/src/buckets';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { getBucketsRuntime } from './runtime';

type Context = { params: Promise<{ origin: string; id: string }> };
type GetBuckets = (actor: ActorContext) => ReturnType<typeof getBucketsRuntime>;

function resolveOrigin(origin: string) {
  if (origin === 'external' || origin === 'managed') return origin;
  throw new BucketError('not_found', 'Bucket was not found.', 404);
}

async function respond(run: () => Promise<unknown>) {
  try {
    return jsonNoStore(await run());
  } catch (error) {
    const auth = authErrorResponse(error);
    if (auth) {
      // Something in a project the account cannot reach: the same answer on every route.
      if (auth.status === 404) return auth;
      const body: { error: string; code?: string } = await auth.json();
      // Keep a specific code from the shared mapper (sign_in_required, confirmation_required, install_conflict).
      const code = body.code ?? (auth.status === 401 ? 'authentication_required' : auth.status === 403 ? 'forbidden' : 'auth_unavailable');
      return jsonNoStore({ ...body, code }, { status: auth.status, headers: auth.headers });
    }
    if (error instanceof BucketError) {
      return jsonNoStore({ error: error.message, code: error.code }, { status: error.status });
    }
    return jsonNoStore({ error: 'Bucket request failed. Try again.', code: 'internal_error' }, { status: 500 });
  }
}

export function bucketsRoute(get: GetBuckets = getBucketsRuntime) {
  return {
    detail(request: Request, { params }: Context) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        const { origin, id } = await params;
        const bucketOrigin = resolveOrigin(origin);
        return (await get(actor)).detail(bucketOrigin, id);
      });
    },
    observe(request: Request, { params }: Context) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        const { origin, id } = await params;
        const bucketOrigin = resolveOrigin(origin);
        return (await get(actor)).observe(bucketOrigin, id);
      });
    },
  };
}

