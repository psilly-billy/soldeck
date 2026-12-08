import { apiRoute } from '../../../../../../api-route';
import { createServiceDomainHandlers } from '../../../../../../service-domains-api';

export const dynamic = 'force-dynamic';
const handlers = createServiceDomainHandlers();
export const GET = apiRoute(handlers.GET);
export const POST = apiRoute(handlers.POST);
