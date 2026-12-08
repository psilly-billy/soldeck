import { apiRoute } from '../../../../../../api-route';
import { legacyOperatorRoutes } from '../../../../../../legacy-operator-api';

export const dynamic = 'force-dynamic';

/** Removes the old soldeck-operator service account, as the signed-in account. Needs `{ "confirm": true }`. */
export const POST = apiRoute(legacyOperatorRoutes().REMOVE);
