import { apiRoute } from '../../../../../api-route';
import { handleOwnershipRequest } from '../../../../../resource-adoption-api';

export const dynamic = 'force-dynamic';

/** "This is mine": the user claims an orphaned Soldeck-labelled resource (see docs/multiple-installs.md). */
export const POST = apiRoute(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  return handleOwnershipRequest('claim', (await params).id, request);
});
