import { projectDeletionRoutes } from '../../../../../../project-deletion-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };
const routes = projectDeletionRoutes();

/** Removes a project that cannot be restored any more from the list of deleted projects. */
export async function POST(request: Request, { params }: Context) {
  return routes.DISMISS(request, (await params).id);
}
