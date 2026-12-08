import { apiRoute } from '../../../../../api-route';
import { getDatabaseMetricsHandler } from '../../../../../database-metrics-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return getDatabaseMetricsHandler((await params).id, request);
});
