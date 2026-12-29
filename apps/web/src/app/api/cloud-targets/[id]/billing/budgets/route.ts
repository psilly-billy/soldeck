import { apiRoute } from '../../../../../../api-route';
import { billingRoute } from '../../../../../../billing-api';

const routes = billingRoute();

export const POST = apiRoute(routes.createBudget);
export const PATCH = apiRoute(routes.updateBudget);
export const DELETE = apiRoute(routes.deleteBudget);
