import { getDiscoverySchedule, updateDiscoverySchedule, getDriftReviewService } from '../../../../../drift-review-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return getDiscoverySchedule((await params).id, request, getDriftReviewService);
}

export async function PATCH(request: Request, { params }: Context) {
  return updateDiscoverySchedule((await params).id, request, getDriftReviewService);
}
