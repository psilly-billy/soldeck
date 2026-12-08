import { apiRoute } from '../../../../api-route';
import { viewApplication, renameApplication, requestApplicationDeletion, getApplications } from '../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return viewApplication((await params).id, getApplications, request);
});

export const PATCH = apiRoute(async (request: Request, { params }: Context) => {
  return renameApplication((await params).id, request);
});

/** Same as `POST /api/applications/{id}/deletion`: a bare request deletes nothing. */
export const DELETE = apiRoute(async (request: Request, { params }: Context) => {
  return requestApplicationDeletion((await params).id, request);
});
