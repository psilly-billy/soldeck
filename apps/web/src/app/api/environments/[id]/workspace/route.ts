import { apiRoute } from '../../../../../api-route';
import { getWorkspaceSnapshot } from '../../../../../workspace-snapshot-api';

export const dynamic = 'force-dynamic';

export const GET = apiRoute(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  return getWorkspaceSnapshot((await params).id, request);
});
