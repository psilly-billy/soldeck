import { apiRoute } from '../../../../../api-route';
import { databaseAdminHandler } from '../../../../../database-admin-api';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };
export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return databaseAdminHandler((await params).id, 'logical-databases', request);
});
export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return databaseAdminHandler((await params).id, 'logical-databases', request);
});
export const DELETE = apiRoute(async (request: Request, { params }: Context) => {
  return databaseAdminHandler((await params).id, 'logical-databases', request);
});

