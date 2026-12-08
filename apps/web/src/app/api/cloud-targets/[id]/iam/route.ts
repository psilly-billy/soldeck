import { apiRoute } from '../../../../../api-route';
import { iamRoute } from '../../../../../iam-api';

export const GET = apiRoute(iamRoute().detail);
