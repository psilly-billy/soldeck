import { launchBlueprint } from '../../../../../blueprints-api';

export const dynamic = 'force-dynamic';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return launchBlueprint((await params).id, request);
}

