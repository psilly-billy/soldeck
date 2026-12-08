import { apiRoute } from '../../../../api-route';
import {
  deleteExternalResource,
  getExternalResource,
  getExternalResourcesService,
  rejectExternalResourceMutation,
} from '../../../../external-resources-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return getExternalResource((await params).id, getExternalResourcesService, request);
});

export const PATCH = apiRoute(async (request: Request, { params }: Context) => {
  return rejectExternalResourceMutation((await params).id, 'reconfigure', getExternalResourcesService, request);
});

export const PUT = apiRoute(async (request: Request, { params }: Context) => {
  return rejectExternalResourceMutation((await params).id, 'reconfigure', getExternalResourcesService, request);
});

/** Same as POST `/delete`: deletes the resource from Google Cloud after the confirmations. */
export const DELETE = apiRoute(async (request: Request, { params }: Context) => {
  return deleteExternalResource((await params).id, request);
});
