import { apiRoute } from '../../../api-route';
import { getExternalResourcesService, listExternalResources } from '../../../external-resources-api';

export const dynamic = 'force-dynamic';

export const GET = apiRoute((request: Request) => {
  return listExternalResources(request, getExternalResourcesService);
});
