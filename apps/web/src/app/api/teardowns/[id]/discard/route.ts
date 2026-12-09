import { apiRoute } from '../../../../../api-route';
import { discardEnvironmentTeardown } from '../../../../../audit-teardown-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return discardEnvironmentTeardown((await params).id, request);
});
