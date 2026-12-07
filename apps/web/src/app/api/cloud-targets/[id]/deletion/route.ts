import { projectDeletionRoutes } from '../../../../../project-deletion-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };
const routes = projectDeletionRoutes();

/** What "Delete project" shows before the user confirms. Read-only. */
export async function GET(request: Request, { params }: Context) {
  return routes.PREVIEW(request, (await params).id);
}

/**
 * Deletes the Google Cloud project as the signed-in account. Refused while Soldeck still manages
 * anything in it. The body is `{ "confirmProjectId": "<the project ID>" }`.
 */
export async function POST(request: Request, { params }: Context) {
  return routes.DELETE_PROJECT(request, (await params).id);
}
