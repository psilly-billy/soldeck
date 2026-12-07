import { forgetCopiedEnvironment, getApplications } from '../../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/** Forget a copied environment's record (admin, database only, no GCP calls). */
export async function POST(request: Request, { params }: Context) {
  return forgetCopiedEnvironment((await params).id, request, getApplications);
}
