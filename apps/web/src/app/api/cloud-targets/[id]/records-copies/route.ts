import { apiRoute } from '../../../../../api-route';
import { recordsRebuildRoute } from '../../../../../records-rebuild-api';

const route = recordsRebuildRoute();
export const GET = apiRoute(route.readList);
export const POST = apiRoute(route.requestList);
