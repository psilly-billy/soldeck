import { apiRoute } from '../../../../../api-route';
import { handleOwnershipRequest } from '../../../../../resource-adoption-api';

export const dynamic = 'force-dynamic';

export const POST = apiRoute(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  return handleOwnershipRequest('confirm', (await params).id, request);
});
