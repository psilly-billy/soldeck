import { apiRoute } from '../../../../../../api-route';
import { getBlueprintSetups, retryBlueprintSetup } from '../../../../../../blueprints-api';

export const dynamic = 'force-dynamic';

export const GET = apiRoute(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  return getBlueprintSetups((await params).id, request);
});

export const POST = apiRoute(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  return retryBlueprintSetup((await params).id, request);
});
