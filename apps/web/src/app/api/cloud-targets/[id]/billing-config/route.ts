import { billingRoute } from '../../../../../billing-api';

const route = billingRoute();
export const PUT = route.saveConfig;
export const DELETE = route.clearConfig;
