import { apiRoute } from '../../../../../api-route';
import { confirmOperationHandler, getOperationsService } from '../../../../../operations-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return confirmOperationHandler((await params).id, request, getOperationsService);
});
