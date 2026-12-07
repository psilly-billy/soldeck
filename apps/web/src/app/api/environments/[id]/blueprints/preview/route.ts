import { previewBlueprint } from '../../../../../../blueprints-api';

export const dynamic = 'force-dynamic';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return previewBlueprint((await params).id, request);
}

