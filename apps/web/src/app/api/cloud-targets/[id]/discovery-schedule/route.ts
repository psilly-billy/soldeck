import { apiRoute } from '../../../../../api-route';
import { getDiscoverySchedule, updateDiscoverySchedule, getDriftReviewService } from '../../../../../drift-review-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return getDiscoverySchedule((await params).id, request, getDriftReviewService);
});

export const PATCH = apiRoute(async (request: Request, { params }: Context) => {
  return updateDiscoverySchedule((await params).id, request, getDriftReviewService);
});
