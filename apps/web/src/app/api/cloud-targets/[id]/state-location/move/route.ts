import { apiRoute } from '../../../../../../api-route';
import { stateLocationRoute } from '../../../../../../state-location-api';

export const POST = apiRoute(stateLocationRoute().move);
