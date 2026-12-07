import { listEnvironments, createEnvironment, getApplications } from '../../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return listEnvironments((await params).id, getApplications, request);
}

export async function POST(request: Request, { params }: Context) {
  return createEnvironment((await params).id, request);
}
