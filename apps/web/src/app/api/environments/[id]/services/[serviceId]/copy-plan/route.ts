import { apiRoute } from '../../../../../../../api-route';
import { getServiceCopyPlan } from '../../../../../../../service-copy-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string; serviceId: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  const { id, serviceId } = await params;
  return getServiceCopyPlan(id, serviceId, request);
});
