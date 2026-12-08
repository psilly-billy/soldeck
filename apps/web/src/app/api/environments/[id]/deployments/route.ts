import { apiRoute } from '../../../../../api-route';
import { listDeployments, postDeployment } from '../../../../../deployments-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return listDeployments((await params).id, request);
});

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return postDeployment((await params).id, request);
});
