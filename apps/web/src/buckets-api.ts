import type { ActorContext } from '../../../packages/core/src/actor';
import { BucketError } from '../../../packages/core/src/buckets';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { getBucketsRuntime } from './runtime';

type Context = { params: Promise<{ origin: string; id: string }> };
type GetBuckets = (actor: ActorContext) => ReturnType<typeof getBucketsRuntime>;

function resolveOrigin(origin: string) {
  if (origin === 'external' || origin === 'managed') return origin;
  throw new BucketError('not_found', 'Bucket was not found.', 404);
}

async function withAuthCode(response: Response): Promise<Response> {
  if (response.status !== 401 && response.status !== 403 && response.status !== 503) return response;
  const body = await response.clone().json() as { error: string; code?: string };
  if (body.code) return response;
  const code = response.status === 401 ? 'authentication_required' : response.status === 403 ? 'forbidden' : 'auth_unavailable';
  return jsonNoStore({ ...body, code }, { status: response.status, headers: response.headers });
}

const answer = async (run: () => Promise<unknown>) => withAuthCode(await respond(run, {
  failure: 'Bucket request failed. Try again.',
  code: 'internal_error',
  errors: error => error instanceof BucketError
    ? jsonNoStore({ error: error.message, code: error.code }, { status: error.status })
    : null,
}));

export function bucketsRoute(get: GetBuckets = getBucketsRuntime) {
  return {
    detail(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        const { origin, id } = await params;
        const bucketOrigin = resolveOrigin(origin);
        return (await get(actor)).detail(bucketOrigin, id);
      });
    },
    observe(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        const { origin, id } = await params;
        const bucketOrigin = resolveOrigin(origin);
        return (await get(actor)).observe(bucketOrigin, id);
      });
    },
  };
}

