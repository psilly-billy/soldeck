import { apiRoute } from '../../../../../api-route';
import { projectCreationRoutes } from '../../../../../project-creation-api';

export const dynamic = 'force-dynamic';

/** Where a new project can go and which billing accounts can be linked, for the signed-in account. Read-only. */
export const GET = apiRoute(projectCreationRoutes().OPTIONS_GET);
