import { apiRoute } from '../../../../api-route';
import { viewApplicationDeletion, getApplicationDeletions } from '../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return viewApplicationDeletion((await params).id, getApplicationDeletions, request);
});
