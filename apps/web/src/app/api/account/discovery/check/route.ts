import { apiRoute } from '../../../../../api-route';
import { accountDiscoveryRoutes } from '../../../../../account-discovery-api';

export const dynamic = 'force-dynamic';

/** Starts (or continues) checking what the account can do in each project. `?refresh=1` re-checks every project. */
export const POST = apiRoute(accountDiscoveryRoutes().POST);
