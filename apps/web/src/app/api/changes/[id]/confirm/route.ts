import { apiRoute } from '../../../../../api-route';
import { confirmStructuralChange } from '../../../../../managed-resources-api';

type Context = { params: Promise<{ id: string }> };

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return confirmStructuralChange((await params).id, request);
});
