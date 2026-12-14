import { apiRoute } from '../../../../api-route';
import { projectCreationRoutes } from '../../../../project-creation-api';

export const dynamic = 'force-dynamic';

const routes = projectCreationRoutes();

/** The signed-in account's current or latest project creation. `?id=` answers one creation. */
export const GET = apiRoute(routes.GET);

/**
 * Records a new Google Cloud project to create and queues it. The worker creates it as the
 * signed-in account, links the billing account when one was chosen, and adds the project to
 * Soldeck, saving each step. Nothing else is created.
 */
export const POST = apiRoute(routes.POST);

/** Cancels the account's creation `?id=` while Soldeck has not asked Google yet. */
export const DELETE = apiRoute(routes.DELETE);
