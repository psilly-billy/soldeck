import { apiRoute } from '../../../../../api-route';
import { listDriftReviewItems, getDriftReviewService } from '../../../../../drift-review-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return listDriftReviewItems((await params).id, request, getDriftReviewService);
});
