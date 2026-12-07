import { rollbackDeployment } from '../../../../../deployments-api';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return rollbackDeployment((await params).id, request);
}
