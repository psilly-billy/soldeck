import { databaseAdminHandler } from '../../../../../database-admin-api';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };
export async function GET(request: Request, { params }: Context) {
  return databaseAdminHandler((await params).id, 'logical-databases', request);
}
export async function POST(request: Request, { params }: Context) {
  return databaseAdminHandler((await params).id, 'logical-databases', request);
}
export async function DELETE(request: Request, { params }: Context) {
  return databaseAdminHandler((await params).id, 'logical-databases', request);
}

