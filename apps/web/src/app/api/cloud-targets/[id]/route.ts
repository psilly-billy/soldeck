import { apiRoute } from '../../../../api-route';
import { changeCloudTarget, renameCloudTarget } from '../../../../cloud-target-api';
import { getCloudTargets } from '../../../../runtime';

type Context = { params: Promise<{ id: string }> };

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return changeCloudTarget((await params).id, 'verify', request, getCloudTargets);
});

export const PATCH = apiRoute(async (request: Request, { params }: Context) => {
  return renameCloudTarget((await params).id, request, getCloudTargets);
});

export const DELETE = apiRoute(async (request: Request, { params }: Context) => {
  return changeCloudTarget((await params).id, 'disconnect', request, getCloudTargets);
});
