import { getExternalResourcesService, triggerDiscovery } from '../../../../../external-resources-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Context) {
  return triggerDiscovery((await params).id, request, getExternalResourcesService);
}
