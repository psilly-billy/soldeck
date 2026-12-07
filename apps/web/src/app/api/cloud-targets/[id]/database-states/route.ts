import { listProjectDatabaseStates } from '../../../../../project-resources-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return listProjectDatabaseStates((await params).id, request);
}
