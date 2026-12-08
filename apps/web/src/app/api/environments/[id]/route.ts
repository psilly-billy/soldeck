import { apiRoute } from '../../../../api-route';
import { deleteEnvironment, getApplications, renameEnvironment, viewEnvironment } from '../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return viewEnvironment((await params).id, getApplications, request);
});

export const PATCH = apiRoute(async (request: Request, { params }: Context) => {
  return renameEnvironment((await params).id, request, getApplications);
});

export const DELETE = apiRoute(async (request: Request, { params }: Context) => {
  return deleteEnvironment((await params).id, request, getApplications);
});
