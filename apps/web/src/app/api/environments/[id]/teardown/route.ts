import { apiRoute } from '../../../../../api-route';
import { getAuditTeardown, listEnvironmentTeardowns, requestEnvironmentTeardown } from '../../../../../audit-teardown-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return listEnvironmentTeardowns((await params).id, getAuditTeardown, request);
});

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return requestEnvironmentTeardown((await params).id, getAuditTeardown, request);
});
