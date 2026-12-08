import { apiRoute } from '../../../../../../../../api-route';
import { iamRoute } from '../../../../../../../../iam-api';

export const POST = apiRoute(iamRoute().setServiceAccountState);
