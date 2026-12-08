import { apiRoute } from '../../../../../../api-route';
import { deleteDeletedDatabaseBackup } from '../../../../../../retained-backups-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string; backupId: string }> };

export const DELETE = apiRoute(async (request: Request, { params }: Context) => {
  const { id, backupId } = await params;
  return deleteDeletedDatabaseBackup(id, backupId, request);
});
