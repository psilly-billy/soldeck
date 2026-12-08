import { apiRoute } from '../../../../api-route';
import { handleOwnershipRequest } from '../../../../resource-adoption-api';

export const dynamic = 'force-dynamic';

export const GET = apiRoute(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  return handleOwnershipRequest('read', (await params).id, request);
});
