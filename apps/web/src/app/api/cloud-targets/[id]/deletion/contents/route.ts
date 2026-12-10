import { apiRoute } from '../../../../../../api-route';
import { projectDeletionRoutes } from '../../../../../../project-deletion-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };
const routes = projectDeletionRoutes();

/**
 * Everything in the project that deleting it would delete, read now from Google Cloud as the
 * signed-in account. Read-only.
 */
export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return routes.CONTENTS(request, (await params).id);
});
