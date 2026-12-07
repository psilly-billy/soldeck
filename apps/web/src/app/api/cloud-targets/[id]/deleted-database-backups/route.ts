import { listDeletedDatabaseBackups } from '../../../../../retained-backups-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return listDeletedDatabaseBackups((await params).id, request);
}
