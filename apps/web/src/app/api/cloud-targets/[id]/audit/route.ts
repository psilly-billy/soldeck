import { apiRoute } from '../../../../../api-route';
import { getAuditTeardown, listCloudTargetAudits, requestCloudTargetAudit } from '../../../../../audit-teardown-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return listCloudTargetAudits((await params).id, getAuditTeardown, request);
});

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return requestCloudTargetAudit((await params).id, getAuditTeardown, request);
});
