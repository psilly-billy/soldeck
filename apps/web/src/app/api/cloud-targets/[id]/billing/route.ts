import { apiRoute } from '../../../../../api-route';
import { billingRoute } from '../../../../../billing-api';

export const GET = apiRoute(billingRoute().detail);
