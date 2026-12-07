import { deleteEnvironment, getApplications, renameEnvironment, viewEnvironment } from '../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return viewEnvironment((await params).id, getApplications, request);
}

export async function PATCH(request: Request, { params }: Context) {
  return renameEnvironment((await params).id, request, getApplications);
}

export async function DELETE(request: Request, { params }: Context) {
  return deleteEnvironment((await params).id, request, getApplications);
}
