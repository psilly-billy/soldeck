import { createProjectEnvironment, getApplications, listProjectEnvironments } from '../../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return listProjectEnvironments((await params).id, getApplications, request);
}

export async function POST(request: Request, { params }: Context) {
  return createProjectEnvironment((await params).id, request, getApplications);
}
