import { apiRoute } from '../../../../../api-route';
import { reconcileEnvironmentTeardown } from '../../../../../audit-teardown-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return reconcileEnvironmentTeardown((await params).id, request);
});
