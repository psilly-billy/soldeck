import {
  deleteExternalResource,
  getExternalResource,
  getExternalResourcesService,
  rejectExternalResourceMutation,
} from '../../../../external-resources-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return getExternalResource((await params).id, getExternalResourcesService, request);
}

export async function PATCH(request: Request, { params }: Context) {
  return rejectExternalResourceMutation((await params).id, 'reconfigure', getExternalResourcesService, request);
}

export async function PUT(request: Request, { params }: Context) {
  return rejectExternalResourceMutation((await params).id, 'reconfigure', getExternalResourcesService, request);
}

/** Same as POST `/delete`: deletes the resource from Google Cloud after the confirmations. */
export async function DELETE(request: Request, { params }: Context) {
  return deleteExternalResource((await params).id, request);
}
