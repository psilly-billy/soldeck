import { listDeployments, postDeployment } from '../../../../../deployments-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return listDeployments((await params).id, request);
}

export async function POST(request: Request, { params }: Context) {
  return postDeployment((await params).id, request);
}
