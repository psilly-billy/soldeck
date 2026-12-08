import { apiRoute } from '../../../../../../../api-route';
import { createServiceDomainHandlers } from '../../../../../../../service-domains-api';

export const dynamic = 'force-dynamic';
const handlers = createServiceDomainHandlers();
export const DELETE = apiRoute(handlers.DELETE);
