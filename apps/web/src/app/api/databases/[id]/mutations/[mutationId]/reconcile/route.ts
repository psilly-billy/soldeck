import { apiRoute } from '../../../../../../../api-route';
import { reconcileDatabaseMutationHandler } from '../../../../../../../database-admin-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string; mutationId: string }> };

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  const { id, mutationId } = await params;
  return reconcileDatabaseMutationHandler(id, mutationId, request);
});
