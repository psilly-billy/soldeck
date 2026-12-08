import { apiRoute } from '../../../../../../api-route';
import { jobScheduleHandler } from '../../../../../../jobs-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ origin: string; id: string }> };

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return jobScheduleHandler(request, await params);
});

