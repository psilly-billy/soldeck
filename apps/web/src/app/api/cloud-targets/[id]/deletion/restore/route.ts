import { projectDeletionRoutes } from '../../../../../../project-deletion-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };
const routes = projectDeletionRoutes();

/** Restores a deleted Google Cloud project as the signed-in account and connects it again. */
export async function POST(request: Request, { params }: Context) {
  return routes.RESTORE(request, (await params).id);
}
