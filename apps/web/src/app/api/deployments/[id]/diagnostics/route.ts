import { apiRoute } from '../../../../../api-route';
import { getDeploymentDiagnostics } from '../../../../../deployment-diagnostics-api';

export const dynamic = 'force-dynamic';

export const GET = apiRoute(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  return getDeploymentDiagnostics(request, (await params).id);
});
