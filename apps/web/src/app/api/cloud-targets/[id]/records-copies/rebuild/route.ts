import { apiRoute } from '../../../../../../api-route';
import { recordsRebuildRoute } from '../../../../../../records-rebuild-api';

const route = recordsRebuildRoute();
export const GET = apiRoute(route.readRebuild);
export const POST = apiRoute(route.requestRebuild);
