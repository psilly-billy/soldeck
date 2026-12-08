import { apiRoute } from '../../../../../../../../api-route';
import { jobCancelHandler } from '../../../../../../../../jobs-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ origin: string; id: string; executionName: string }> };

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return jobCancelHandler(request, await params);
});

