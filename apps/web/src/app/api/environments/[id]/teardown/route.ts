import { getAuditTeardown, listEnvironmentTeardowns, requestEnvironmentTeardown } from '../../../../../audit-teardown-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return listEnvironmentTeardowns((await params).id, getAuditTeardown, request);
}

export async function POST(request: Request, { params }: Context) {
  return requestEnvironmentTeardown((await params).id, getAuditTeardown, request);
}
