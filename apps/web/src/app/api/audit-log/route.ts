import { apiRoute } from '../../../api-route';
import { queryAuditLog, rejectAuditLogMutation } from '../../../audit-log-api';

export const dynamic = 'force-dynamic';

export const GET = apiRoute((request: Request) => {
  return queryAuditLog(request);
});

export const POST = apiRoute((request: Request) => {
  return rejectAuditLogMutation(request);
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
