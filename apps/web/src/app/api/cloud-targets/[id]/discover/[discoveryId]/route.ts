import { apiRoute } from '../../../../../../api-route';
import { getDiscoveryStatus, getExternalResourcesService } from '../../../../../../external-resources-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string; discoveryId: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  const { id, discoveryId } = await params;
  return getDiscoveryStatus(id, discoveryId, request, getExternalResourcesService);
});
