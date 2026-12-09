import { apiRoute } from '../../../../../api-route';
import { discardStructuralChange } from '../../../../../managed-resources-api';

type Context = { params: Promise<{ id: string }> };

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return discardStructuralChange((await params).id, request);
});
