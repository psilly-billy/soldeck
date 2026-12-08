import { apiRoute } from '../../../../../api-route';
import { apisRoute } from '../../../../../apis-api';

export const GET = apiRoute(apisRoute().list);
