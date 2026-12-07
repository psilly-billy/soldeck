import { reconcileDatabaseMutationHandler } from '../../../../../../../database-admin-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string; mutationId: string }> };

export async function POST(request: Request, { params }: Context) {
  const { id, mutationId } = await params;
  return reconcileDatabaseMutationHandler(id, mutationId, request);
}
