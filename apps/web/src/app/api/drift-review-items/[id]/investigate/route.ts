import { apiRoute } from '../../../../../api-route';
import { transitionDriftReviewItem, getDriftReviewService } from '../../../../../drift-review-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return transitionDriftReviewItem((await params).id, request, getDriftReviewService, 'investigating');
});
