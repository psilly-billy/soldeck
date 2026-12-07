import { getAuditLogEntry, getAuditLogExplorer, rejectAuditLogMutation } from '../../../../audit-log-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return getAuditLogEntry((await params).id, getAuditLogExplorer, request);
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
