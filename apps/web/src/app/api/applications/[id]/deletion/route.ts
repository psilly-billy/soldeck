import { apiRoute } from '../../../../../api-route';
import { previewApplicationDeletion, requestApplicationDeletion, getApplicationDeletions } from '../../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return previewApplicationDeletion((await params).id, getApplicationDeletions, request);
});

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return requestApplicationDeletion((await params).id, request);
});
