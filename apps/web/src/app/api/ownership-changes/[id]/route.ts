import { handleOwnershipRequest } from '../../../../resource-adoption-api';

export const dynamic = 'force-dynamic';

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleOwnershipRequest('read', (await params).id, request);
}
