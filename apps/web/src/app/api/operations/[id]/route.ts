import { apiRoute } from '../../../../api-route';
import { getOperationHandler, getOperationsService } from '../../../../operations-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return getOperationHandler((await params).id, getOperationsService, request);
});
