import { apiRoute } from '../../../../api-route';
import { accountDiscoveryRoutes } from '../../../../account-discovery-api';

export const dynamic = 'force-dynamic';

/** The signed-in account's organisations, folders and projects, with what it can do in each. `?refresh=1` lists them again. */
export const GET = apiRoute(accountDiscoveryRoutes().GET);
