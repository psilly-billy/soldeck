import { apiRoute } from '../../../../../api-route';
import { reconcileStructuralChange } from '../../../../../managed-resources-api';

type Context = { params: Promise<{ id: string }> };

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return reconcileStructuralChange((await params).id, request);
});
