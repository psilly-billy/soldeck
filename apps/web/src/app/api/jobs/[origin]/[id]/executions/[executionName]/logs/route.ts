import { apiRoute } from '../../../../../../../../api-route';
import { jobLogsHandler } from '../../../../../../../../jobs-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ origin: string; id: string; executionName: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return jobLogsHandler(request, await params);
});

