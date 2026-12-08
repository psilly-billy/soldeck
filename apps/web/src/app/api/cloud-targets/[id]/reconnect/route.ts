import { apiRoute } from '../../../../../api-route';
import { reconnectCloudTarget } from '../../../../../cloud-target-api';
import { getCloudTargets } from '../../../../../runtime';

type Context = { params: Promise<{ id: string }> };

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return reconnectCloudTarget((await params).id, request, getCloudTargets);
});
