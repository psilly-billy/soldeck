import { apiRoute } from '../../../../../api-route';
import { listDeletedDatabaseBackups } from '../../../../../retained-backups-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return listDeletedDatabaseBackups((await params).id, request);
});
