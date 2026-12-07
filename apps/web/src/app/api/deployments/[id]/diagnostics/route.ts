import { getDeploymentDiagnostics } from '../../../../../deployment-diagnostics-api';

export const dynamic = 'force-dynamic';

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return getDeploymentDiagnostics(request, (await params).id);
}
