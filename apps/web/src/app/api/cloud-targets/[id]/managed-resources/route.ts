import { listProjectManagedResources } from '../../../../../project-resources-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return listProjectManagedResources((await params).id, request);
}
