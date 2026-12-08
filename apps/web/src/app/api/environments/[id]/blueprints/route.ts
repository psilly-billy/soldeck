import { apiRoute } from '../../../../../api-route';
import { launchBlueprint } from '../../../../../blueprints-api';

export const dynamic = 'force-dynamic';

export const POST = apiRoute(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  return launchBlueprint((await params).id, request);
});

