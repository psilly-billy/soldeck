import { apiRoute } from '../../../../../api-route';
import { forgetCopiedEnvironment, getApplications } from '../../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/** Forget a copied environment's record (admin, database only, no GCP calls). */
export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return forgetCopiedEnvironment((await params).id, request, getApplications);
});
