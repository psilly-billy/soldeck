import { apiRoute } from '../../../../../api-route';
import { rollbackDeployment } from '../../../../../deployments-api';

export const POST = apiRoute(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  return rollbackDeployment((await params).id, request);
});
