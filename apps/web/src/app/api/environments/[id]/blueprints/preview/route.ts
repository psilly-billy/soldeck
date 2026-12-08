import { apiRoute } from '../../../../../../api-route';
import { previewBlueprint } from '../../../../../../blueprints-api';

export const dynamic = 'force-dynamic';

export const POST = apiRoute(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  return previewBlueprint((await params).id, request);
});

