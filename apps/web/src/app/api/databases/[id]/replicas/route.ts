import { databaseAdminHandler } from '../../../../../database-admin-api';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };
export async function GET(request: Request, { params }: Context) {
  return databaseAdminHandler((await params).id, 'replicas', request);
}

