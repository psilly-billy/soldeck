import { apiRoute } from '../../../../../api-route';
import { databaseAdminHandler } from '../../../../../database-admin-api';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };
export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return databaseAdminHandler((await params).id, 'users', request);
});
export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return databaseAdminHandler((await params).id, 'users', request);
});
export const PATCH = apiRoute(async (request: Request, { params }: Context) => {
  return databaseAdminHandler((await params).id, 'users', request);
});
export const DELETE = apiRoute(async (request: Request, { params }: Context) => {
  return databaseAdminHandler((await params).id, 'users', request);
});

