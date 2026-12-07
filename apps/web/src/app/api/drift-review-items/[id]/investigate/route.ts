import { transitionDriftReviewItem, getDriftReviewService } from '../../../../../drift-review-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Context) {
  return transitionDriftReviewItem((await params).id, request, getDriftReviewService, 'investigating');
}
