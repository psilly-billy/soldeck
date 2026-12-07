import { queryAuditLog, rejectAuditLogMutation } from '../../../audit-log-api';

export const dynamic = 'force-dynamic';

export function GET(request: Request) {
  return queryAuditLog(request);
}

export function POST(request?: Request) {
  return rejectAuditLogMutation(request);
}

export function PUT(request?: Request) {
  return rejectAuditLogMutation(request);
}

export function PATCH(request?: Request) {
  return rejectAuditLogMutation(request);
}

export function DELETE(request?: Request) {
  return rejectAuditLogMutation(request);
}
