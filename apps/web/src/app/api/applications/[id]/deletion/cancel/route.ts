import { apiRoute } from '../../../../../../api-route';
import { cancelApplicationDeletion } from '../../../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return cancelApplicationDeletion((await params).id, request);
});
