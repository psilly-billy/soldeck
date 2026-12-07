import { getExternalResourcesService, listExternalResources } from '../../../external-resources-api';

export const dynamic = 'force-dynamic';

export function GET(request: Request) {
  return listExternalResources(request, getExternalResourcesService);
}
