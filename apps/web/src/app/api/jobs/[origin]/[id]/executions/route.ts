import { apiRoute } from '../../../../../../api-route';
import { jobExecutionsHandler } from '../../../../../../jobs-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ origin: string; id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return jobExecutionsHandler(request, await params);
});

