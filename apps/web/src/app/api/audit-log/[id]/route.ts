import { apiRoute } from '../../../../api-route';
import { getAuditLogEntry, getAuditLogExplorer, rejectAuditLogMutation } from '../../../../audit-log-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return getAuditLogEntry((await params).id, getAuditLogExplorer, request);
});

export const PUT = apiRoute((request: Request) => {
  return rejectAuditLogMutation(request);
});

export const PATCH = apiRoute((request: Request) => {
  return rejectAuditLogMutation(request);
});

export const DELETE = apiRoute((request: Request) => {
  return rejectAuditLogMutation(request);
});
