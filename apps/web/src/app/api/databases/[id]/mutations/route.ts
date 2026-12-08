import { apiRoute } from '../../../../../api-route';
import { listDatabaseMutationsHandler } from '../../../../../database-admin-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return listDatabaseMutationsHandler((await params).id, request);
});
