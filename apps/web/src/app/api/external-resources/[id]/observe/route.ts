import { apiRoute } from '../../../../../api-route';
import {
  getExternalDiscoveryPort,
  getExternalResourcesService,
  observeExternalResource,
} from '../../../../../external-resources-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return observeExternalResource(
    (await params).id,
    getExternalResourcesService,
    getExternalDiscoveryPort(request.signal),
    request,
  );
});
