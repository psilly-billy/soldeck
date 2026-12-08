import { apiRoute } from '../../../../../api-route';
import {
  getOperationsService,
  listDatabaseBackupsHandler,
  triggerDatabaseBackupHandler,
} from '../../../../../operations-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return listDatabaseBackupsHandler((await params).id, request, getOperationsService);
});

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return triggerDatabaseBackupHandler((await params).id, request, getOperationsService);
});
