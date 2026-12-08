import { apiRoute } from '../../../../../api-route';
import { legacyOperatorRoutes } from '../../../../../legacy-operator-api';

export const dynamic = 'force-dynamic';

/** Read-only: what the old soldeck-operator service account still holds in this project. */
export const GET = apiRoute(legacyOperatorRoutes().GET);
