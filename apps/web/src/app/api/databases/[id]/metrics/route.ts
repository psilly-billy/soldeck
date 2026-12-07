import { getDatabaseMetricsHandler } from '../../../../../database-metrics-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return getDatabaseMetricsHandler((await params).id, request);
}
