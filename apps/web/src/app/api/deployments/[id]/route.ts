import { getDeployments, viewDeployment } from '../../../../deployments-api';

export const dynamic = 'force-dynamic';

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return viewDeployment((await params).id, getDeployments, request);
}
