import { apiRoute } from '../../../../../api-route';
import { listEnvironments, createEnvironment, getApplications } from '../../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return listEnvironments((await params).id, getApplications, request);
});

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return createEnvironment((await params).id, request);
});
