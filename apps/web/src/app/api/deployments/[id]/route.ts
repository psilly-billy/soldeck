import { apiRoute } from '../../../../api-route';
import { getDeployments, viewDeployment } from '../../../../deployments-api';

export const dynamic = 'force-dynamic';

export const GET = apiRoute(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  return viewDeployment((await params).id, getDeployments, request);
});
