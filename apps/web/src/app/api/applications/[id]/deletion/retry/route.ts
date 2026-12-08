import { apiRoute } from '../../../../../../api-route';
import { retryApplicationDeletion } from '../../../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return retryApplicationDeletion((await params).id, request);
});
