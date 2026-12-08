import { apiRoute } from '../../../../api-route';
import { projectCreationRoutes } from '../../../../project-creation-api';

export const dynamic = 'force-dynamic';

const routes = projectCreationRoutes();

/** The signed-in account's current or latest project creation. `?id=` answers one creation. */
export const GET = apiRoute(routes.GET);

/**
 * Creates a new Google Cloud project as the signed-in account, links the billing account when one
 * was chosen, and adds the project to Soldeck. Nothing else is created.
 */
export const POST = apiRoute(routes.POST);
