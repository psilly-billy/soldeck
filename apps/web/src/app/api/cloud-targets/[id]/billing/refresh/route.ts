import { apiRoute } from '../../../../../../api-route';
import { billingRoute } from '../../../../../../billing-api';

export const POST = apiRoute(billingRoute().refresh);
