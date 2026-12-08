import { apiRoute } from '../../../../../api-route';
import { createProjectEnvironment, getApplications, listProjectEnvironments } from '../../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return listProjectEnvironments((await params).id, getApplications, request);
});

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return createProjectEnvironment((await params).id, request, getApplications);
});
