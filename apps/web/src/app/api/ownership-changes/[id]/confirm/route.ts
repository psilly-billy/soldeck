import { handleOwnershipRequest } from '../../../../../resource-adoption-api';

export const dynamic = 'force-dynamic';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleOwnershipRequest('confirm', (await params).id, request);
}
