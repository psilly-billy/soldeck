import { apiRoute } from '../../../../../api-route';
import { previewDisconnect } from '../../../../../cloud-target-api';
import { getCloudTargets } from '../../../../../runtime';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/** What disconnecting the project leaves running in Google Cloud. Read-only. */
export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return previewDisconnect((await params).id, request, getCloudTargets);
});
