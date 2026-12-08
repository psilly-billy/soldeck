import { apiRoute } from '../../../../../api-route';
import { listProjectManagedResources } from '../../../../../project-resources-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return listProjectManagedResources((await params).id, request);
});
