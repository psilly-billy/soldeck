import { getDatabaseMutationHandler } from '../../../../../../database-admin-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string; mutationId: string }> };

export async function GET(request: Request, { params }: Context) {
  const { id, mutationId } = await params;
  return getDatabaseMutationHandler(id, mutationId, request);
}
