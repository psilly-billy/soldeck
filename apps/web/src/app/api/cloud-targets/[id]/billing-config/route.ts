import { apiRoute } from '../../../../../api-route';
import { billingRoute } from '../../../../../billing-api';

const route = billingRoute();
export const PUT = apiRoute(route.saveConfig);
export const DELETE = apiRoute(route.clearConfig);
