import {
  getOperationsService,
  listDatabaseBackupsHandler,
  triggerDatabaseBackupHandler,
} from '../../../../../operations-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return listDatabaseBackupsHandler((await params).id, request, getOperationsService);
}

export async function POST(request: Request, { params }: Context) {
  return triggerDatabaseBackupHandler((await params).id, request, getOperationsService);
}
