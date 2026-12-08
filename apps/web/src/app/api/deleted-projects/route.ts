import { apiRoute } from '../../../api-route';
import { projectDeletionRoutes } from '../../../project-deletion-api';

export const dynamic = 'force-dynamic';

const routes = projectDeletionRoutes();

/** Projects deleted in Google Cloud, with what Google says about each now. Read-only. */
export const GET = apiRoute(routes.LIST);
