import { apiRoute } from '../../../../../api-route';
import { getExternalResourcesService, readArchitecture } from '../../../../../external-resources-api';

export const dynamic = 'force-dynamic';

export const GET = apiRoute(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  return readArchitecture((await params).id, request, getExternalResourcesService);
});
