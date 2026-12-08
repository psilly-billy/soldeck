import { apiRoute } from '../../../../../api-route';
import { stateLocationRoute } from '../../../../../state-location-api';

export const GET = apiRoute(stateLocationRoute().detail);
