import { apiRoute } from '../../../../../api-route';
import { listProjectDatabaseStates } from '../../../../../project-resources-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return listProjectDatabaseStates((await params).id, request);
});
